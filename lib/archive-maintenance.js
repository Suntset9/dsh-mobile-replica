import { randomUUID, createHash } from 'node:crypto';
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  realpath,
  stat,
  lstat,
  readdir,
  open,
  unlink,
} from 'node:fs/promises';
import { resolve, join, basename, dirname, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { hostHomes } from './paths.js';
import { runtimeRequire } from './desktop-model.js';
import { HttpError } from './store.js';

const plainFile = /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const exists = (path) =>
  lstat(path).then(
    () => true,
    (e) => {
      if (e.code === 'ENOENT') return false;
      throw e;
    }
  );
async function atomic(path, bytes) {
  const tmp = path + '.' + randomUUID();
  await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 });
  try {
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
export async function prepareArchiveCleanup(ctx, root, ids, revision) {
  if (!ids.length) throw new HttpError(400, '没有已归档的会话');
  const persistence = ctx.get('sessionPersistence');
  if (!persistence?.list) throw new HttpError(501, '宿主没有会话存储清单');
  const snapshots = new Map((await persistence.list()).map((s) => [s.header.id, s]));
  const home = await realpath(hostHomes()[0]),
    base = join(home, 'sessions'),
    items = [];
  for (const id of ids) {
    const loc = snapshots.get(id)?.location;
    if (!loc || loc.kind !== 'jsonl' || typeof loc.path !== 'string')
      throw new HttpError(501, '当前存储未提供可隔离的 JSONL 日志');
    const path = await realpath(loc.path),
      rel = relative(base, path);
    if (rel.startsWith('..') || isAbsolute(rel) || !plainFile.test(basename(path)))
      throw new HttpError(409, '会话存储位置已变化');
    const s = await stat(path);
    items.push({ id, path: rel, dev: s.dev, ino: s.ino, size: s.size, mtime: s.mtimeMs });
  }
  const dir = join(root, 'archive-maintenance');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'pending.json'),
    plan = { revision, home, pid: process.pid, items };
  try {
    await writeFile(path, JSON.stringify(plan), { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const previous = JSON.parse(await readFile(path));
    if (previous.revision !== revision) throw new HttpError(409, '已有其他清理计划');
  }
  return { queued: items.length };
}
async function lease(path) {
  const fd = await open(path, 'a+', 0o600);
  try {
    try {
      await runtimeRequire()('@deepseek-ai/node-addon-system/flock').tryLockExclusive(fd.fd);
    } catch (e) {
      if (!['ERR_DLOPEN_FAILED', 'MODULE_NOT_FOUND'].includes(e.code)) throw e;
      // A hardened macOS Node may only load addons signed by its own vendor. Inherit the same open descriptor.
      execFileSync('python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)'], {
        stdio: ['ignore', 'ignore', 'pipe', fd.fd],
      });
    }
    return fd;
  } catch (e) {
    await fd.close();
    throw new HttpError(409, '无法取得宿主文件的独占维护锁');
  }
}
export async function archivePlan(root, cancel = false) {
  const dir = join(root, 'archive-maintenance'),
    file = join(dir, 'pending.json');
  if (!(await exists(file))) return { count: 0 };
  const lock = await lease(join(dir, 'working.lock'));
  try {
    if (!(await exists(file))) return { count: 0 };
    const plan = JSON.parse(await readFile(file));
    if (cancel) await unlink(file);
    return { count: cancel ? 0 : plan.items.length };
  } finally {
    await lock.close();
  }
}
export async function sweepArchives(root) {
  const dir = join(root, 'archive-maintenance'),
    file = join(dir, 'pending.json');
  if (!(await exists(file))) return { moved: 0 };
  const lock = await lease(join(dir, 'working.lock')),
    leases = [];
  try {
    const plan = JSON.parse(await readFile(file)),
      home = await realpath(plan.home);
    try {
      process.kill(plan.pid, 0);
      throw new Error('请先退出提交清理计划的 DSH 宿主');
    } catch (e) {
      if (e.code !== 'ESRCH') throw e;
    }
    if (home === join(homedir(), '.dsh')) {
      const names = execFileSync('ps', ['-Ac', '-o', 'comm='], { encoding: 'utf8' });
      if (
        names
          .split('\n')
          .some((n) => /^(DeepSeekRuntime|DeepSeek Harness|DeepSeek Harness Runtime)$/.test(n.trim()))
      )
        throw new Error('桌面 DSH 正在运行');
    }
    const registryPath = join(home, 'storages', 'workspace.json'),
      original = await readFile(registryPath),
      registry = JSON.parse(original);
    const archived = new Set(registry.global?.archivedSessionIds || []);
    const segments = join(home, 'sessions', '.segments');
    if ((await exists(segments)) && (await readdir(segments)).some((n) => n.endsWith('.json')))
      throw new Error('宿主出现了分段存储路由，请重新核对清理计划');
    const bin = join(home, 'storages', 'mobile-archived-logs', plan.revision);
    await mkdir(bin, { recursive: true, mode: 0o700 });
    const moved = new Set(),
      pending = [];
    for (const row of plan.items) {
      if (!/^[\w-]{1,100}$/.test(row.id) || !archived.has(row.id)) continue;
      const base = join(home, 'sessions'),
        source = resolve(base, row.path),
        dst = join(bin, row.id + '-' + basename(source));
      if (!source.startsWith(base + '/') || !plainFile.test(basename(source)))
        throw new Error('清理清单路径无效');
      if ((await exists(dst)) && !(await exists(source))) {
        moved.add(row.id);
        continue;
      }
      leases.push(await lease(join(dirname(source), 'session.lock')));
      const registered = await realpath(source),
        v = await lstat(registered);
      if (
        registered !== source ||
        !v.isFile() ||
        v.dev !== row.dev ||
        v.ino !== row.ino ||
        v.size !== row.size ||
        v.mtimeMs !== row.mtime
      )
        throw new Error('队列中的会话已有修改，已停止');
      if (await exists(dst)) throw new Error('回收位置已有其他文件');
      pending.push({ source, dst, id: row.id });
    }
    if (digest(await readFile(registryPath)) !== digest(original))
      throw new Error('宿主登记在维护期间发生变化');
    const relocated = [];
    try {
      for (const item of pending) {
        await rename(item.source, item.dst);
        relocated.push(item);
        moved.add(item.id);
      }
      if (moved.size) {
        for (const key of ['archivedSessionIds', 'pinnedSessionIds'])
          if (Array.isArray(registry.global[key]))
            registry.global[key] = registry.global[key].filter((id) => !moved.has(id));
        for (const w of Object.values(registry.tables?.workspaces || {}))
          if (Array.isArray(w.sessionIds)) w.sessionIds = w.sessionIds.filter((id) => !moved.has(id));
        if (digest(await readFile(registryPath)) !== digest(original))
          throw new Error('工作区登记发生变化');
        await atomic(registryPath, JSON.stringify(registry, null, 2) + '\n');
      }
    } catch (e) {
      for (const item of relocated.reverse())
        if (!(await exists(item.source))) await rename(item.dst, item.source);
      throw e;
    }
    await atomic(join(bin, 'receipt.json'), JSON.stringify({ plan, moved: [...moved] }));
    await unlink(file);
    return { moved: moved.size };
  } finally {
    await Promise.all(leases.map((fd) => fd.close()));
    await lock.close();
  }
}
