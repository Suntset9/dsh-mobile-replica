// P2：分片上传 + 允许区内的文件读取。
//
// 设计口径与上游 lib/mobile/uploads.js、lib/mobile/file-read.js 一致，但只保留本网关
// 用到的部分：按工作区限定路径、JSON + base64 分片、有序收片和幂等收口。
//
// 为什么分片：单请求体在网关这一层就有上限（`bodyOf` 的 limit），手机网络也不稳，
// 只重传坏掉的那一片比整份重传便宜得多。
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, existsSync, promises as fsp } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { selectedWorkspace, workspacePath } from './workspace.js';
import { HttpError } from './store.js';

// 这些数字都是「原始字节」，base64 之后约 ×1.33；网关的请求体上限按 base64 后的长度算。
const chunkDefault = 256 * 1024;
const chunkMax = 2 * 1024 * 1024;
const readMax = 1024 * 1024;
const stagingTtlMs = 30 * 60 * 1000;
const finishedTtlMs = 10 * 60 * 1000;

function kindOf(name) {
  const ext = extname(name).toLowerCase().replace('.', '');
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic'].includes(ext)) return 'image';
  if (['md', 'txt', 'json', 'js', 'mjs', 'ts', 'tsx', 'py', 'css', 'html', 'yml', 'yaml', 'sh'].includes(ext)) return 'text';
  if (['pdf'].includes(ext)) return 'pdf';
  return ext ? 'file' : 'file';
}

/** 文件名去掉路径分隔与控制字符；空名回一个兜底名。 */
function safeName(raw) {
  const base = basename(String(raw || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f]/g, '').trim();
  return base && base !== '.' && base !== '..' ? base.slice(0, 180) : 'upload.bin';
}

export function createFiles({ stateRoot, workspaceRoot, home, attachmentRoots, assertWritable = () => {}, resolveWorkspace }) {
  // 宿主附件库：<home>/attachments/v1/objects/<前两位>/<sha256>，id 就是 sha256:<hex>。
  // 桌面端读的就是这份文件，所以手机传上来的图在 Mac 上能直接看到。
  // 附件可能在宿主 home 里（挂进桌面宿主时），也可能在我们自己的沙箱里（独立跑时）。
  const attachmentsRoots = (attachmentRoots && attachmentRoots.length ? attachmentRoots
    : [home ? resolve(home, 'attachments', 'v1', 'objects') : resolve(stateRoot, 'attachments')]);
  const attachmentsRoot = attachmentsRoots[0];
  const scopeOf = input => resolveWorkspace ? resolveWorkspace(input.workspace, input.session) : selectedWorkspace(input.workspace, workspaceRoot, home);
  const staging = join(stateRoot, 'uploads');
  const inbox = join(stateRoot, 'inbox');
  /** uploadId → { name, destDir, path, received, bytes, expiresAt } */
  const jobs = new Map();
  /** uploadId → 收口结果，供重复 finish 回放 */
  const finished = new Map();

  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.expiresAt > now) continue;
      jobs.delete(id);
      fsp.rm(job.path, { force: true }).catch(() => {});
    }
    for (const [id, done] of finished) if (done.at + finishedTtlMs <= now) finished.delete(id);
  }, 60_000);
  sweepTimer.unref?.();

  async function destDirOf(root, input) {
    if (typeof input !== 'string') throw new HttpError(400, 'destPath 必须是字符串');
    const dir = await workspacePath(root, input);
    if (!(await fsp.stat(dir)).isDirectory()) throw new HttpError(400, '目标不是目录');
    return dir;
  }

  async function placeFile(source, dir, name) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 0; i < 200; i += 1) {
      const candidate = join(dir, i === 0 ? name : `${stem}-${i}${ext}`);
      try {
        try { await fsp.link(source, candidate); }
        catch (error) {
          if (error.code !== 'EXDEV') throw error;
          await fsp.copyFile(source, candidate, constants.COPYFILE_EXCL);
        }
        return candidate;
      } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    throw new HttpError(500, '同名文件太多，换一个名字再传');
  }

  const files = {
    async begin(input = {}) {
      const name = safeName(input.name);
      const { path: root } = await scopeOf(input);
      assertWritable(root);
      const destDir = resolveWorkspace || input.destPath || input.workspace !== undefined
        ? await destDirOf(root, input.destPath || '.') : null;
      if(destDir)assertWritable(destDir);
      await fsp.mkdir(staging, { recursive: true });
      const uploadId = randomUUID();
      const path = join(staging, `${uploadId}.part`);
      await fsp.writeFile(path, Buffer.alloc(0));
      jobs.set(uploadId, { name, workspace: input.workspace, session:input.session, destDir, path, received: 0, bytes: 0, expiresAt: Date.now() + stagingTtlMs });
      return { uploadId, chunkSize: chunkDefault, maxChunkSize: chunkMax, name };
    },

    async chunk(input = {}) {
      const uploadId = String(input.uploadId || '');
      const job = jobs.get(uploadId);
      if (!job) throw new HttpError(404, '上传会话不存在或已结束');
      const index = Number(input.index);
      if (!Number.isInteger(index) || index < 0) throw new HttpError(400, 'index 必须是非负整数');
      if (typeof input.data !== 'string') throw new HttpError(400, 'data 必须是 base64 字符串');
      // 重传同一片按成功处理：手机只会在超时后才重发，不能因此判整个上传失败。
      if (index < job.received) return { received: job.received, receivedBytes: job.bytes };
      if (index > job.received) throw new HttpError(409, `期望分片 ${job.received}，收到 ${index}`);
      let buffer;
      try { buffer = Buffer.from(input.data, 'base64'); } catch { buffer = null; }
      if (!buffer || buffer.length === 0 || buffer.toString('base64') !== input.data.replace(/\s+/g, '')) {
        throw new HttpError(400, 'data 不是合法 base64');
      }
      await fsp.appendFile(job.path, buffer);
      job.received += 1;
      job.bytes += buffer.length;
      job.expiresAt = Date.now() + stagingTtlMs;
      return { received: job.received, receivedBytes: job.bytes };
    },

    async finish(input = {}) {
      const uploadId = String(input.uploadId || '');
      const replay = finished.get(uploadId);
      if (replay) return { path: replay.path, name: replay.name, bytes: replay.bytes };
      const job = jobs.get(uploadId);
      if (!job) throw new HttpError(404, '上传会话不存在或已结束');
      const root = await scopeOf(job);
      assertWritable(root.path);
      const dir = job.destDir ? await destDirOf(root.path, job.destDir) : join(inbox, new Date().toISOString().slice(0, 10));
      if(job.destDir)assertWritable(dir);
      if (!job.destDir) await fsp.mkdir(dir, { recursive: true });
      const target = await placeFile(job.path, dir, job.name);
      await fsp.rm(job.path, { force: true });
      jobs.delete(uploadId);
      const result = { path: target, name: basename(target), bytes: job.bytes };
      finished.set(uploadId, { ...result, at: Date.now() });
      return result;
    },

    /** 附件库直读：attachmentId 形如 sha256:<64 位十六进制>，磁盘文件名是去掉前缀那段。 */
    async readAttachment(attachmentId) {
      const match = /^sha256:([0-9a-f]{64})$/.exec(String(attachmentId || ''));
      if (!match) throw new HttpError(400, '附件编号形状不对');
      // 逐个候选找，找到就用（桌面宿主的附件在 ~/.dsh/attachments）。
      let target = '';
      for (const base of attachmentsRoots) {
        const candidate = join(base, match[1].slice(0, 2), match[1]);
        if (existsSync(candidate)) { target = candidate; break; }
        if (!target) target = candidate;
      }
      const stat = await fsp.stat(target).catch(() => null);
      if (!stat) throw new HttpError(404, '附件不在本机附件库里');
      if (stat.size > 8 * 1024 * 1024) throw new HttpError(413, '附件过大，请到 Mac 上查看');
      const bytes = await fsp.readFile(target);
      return { attachmentId, bytes: bytes.length, data: bytes.toString('base64') };
    },

    async putAttachment({ mediaType, bytes, width = 0, height = 0 }) {
      const digest = createHash('sha256').update(bytes).digest('hex');
      const dir = join(attachmentsRoot, digest.slice(0, 2));
      const target = join(dir, digest);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(target, bytes);
      return {
        attachmentId: `sha256:${digest}`,
        mediaType,
        bytes: bytes.length,
        width: Number(width) || 0,
        height: Number(height) || 0,
      };
    },

    async abort(input = {}) {
      const uploadId = String(input.uploadId || '');
      const job = jobs.get(uploadId);
      if (job) {
        jobs.delete(uploadId);
        await fsp.rm(job.path, { force: true });
      }
      return { aborted: true };
    },

    /** 列目录：@ 引用文件用，只列一层，按目录优先 + 名字排序，最多 200 条。 */
    async list(input = {}) {
      const wanted = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : '.';
      const scope = await scopeOf(input);
      const root = await workspacePath(scope.path, wanted);
      const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => null);
      if (!entries) throw new HttpError(404, '目录不存在');
      return {
        path: root,
        entries: entries.map(entry => ({ name: entry.name, dir: entry.isDirectory() }))
          .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name))
          .slice(0, 200),
      };
    },

    /** 允许区内的定长读取；返回 base64，客户端自己拼。 */
    async read(input = {}) {
      const path = await this.resolveAllowed(input);
      const stat = await fsp.stat(path);
      if (!stat.isFile()) throw new HttpError(400, '不是普通文件');
      const offset = Number.isInteger(Number(input.offset)) && Number(input.offset) > 0 ? Number(input.offset) : 0;
      const wanted = Number.isInteger(Number(input.length)) && Number(input.length) > 0
        ? Math.min(Number(input.length), readMax) : readMax;
      if (offset >= stat.size) return { path, bytes: 0, offset, total: stat.size, eof: true, data: '' };
      const length = Math.min(wanted, stat.size - offset);
      const handle = await fsp.open(path, 'r');
      let buffer;
      try {
        buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        buffer = buffer.subarray(0, bytesRead);
      } finally { await handle.close(); }
      const next = offset + buffer.length;
      return { path, bytes: buffer.length, offset, total: stat.size, eof: next >= stat.size, data: buffer.toString('base64'),
        sha256: createHash('sha256').update(buffer).digest('hex') };
    },

    // 只删文件，不删目录：手机端一次误触不该让某个目录连内容一起消失。
    async create(input = {}) {
      const scope = await scopeOf(input);
      assertWritable(scope.path);
      if (typeof input.name !== 'string' || !input.name || safeName(input.name) !== input.name) throw new HttpError(400, '文件名无效');
      const parent = await destDirOf(scope.path, input.path || '.');
      const at = join(parent, input.name);
      assertWritable(at);
      try {
        if (input.directory === true) await fsp.mkdir(at);
        else await fsp.writeFile(at, String(input.text || ''), { flag: 'wx', mode: 0o600 });
      } catch (e) { if (e.code === 'EEXIST') throw new HttpError(409, '已有同名文件'); throw e; }
      return { path: at };
    },
    async rename(input = {}) {
      assertWritable((await scopeOf(input)).path);
      const path = await this.resolveAllowed(input);
      assertWritable(await workspacePath((await scopeOf(input)).path,path));
      const name = input.name;
      if (typeof name !== 'string' || !name || safeName(name) !== name) throw new HttpError(400, '文件名无效');
      if (!(await fsp.lstat(path)).isFile()) throw new HttpError(400, '请选择普通文件');
      const dest = join(dirname(path), name);
      if (dest === path) return { path };
      // link is exclusive even when another device creates the destination concurrently.
      try { await fsp.link(path, dest); } catch (e) { if (e.code === 'EEXIST') throw new HttpError(409, '目标文件已存在'); throw e; }
      try { await fsp.unlink(path); } catch (e) { await fsp.unlink(dest).catch(() => {}); throw e; }
      return { path: dest };
    },
    async remove(input = {}) {
      assertWritable((await scopeOf(input)).path);
      const path = await this.resolveAllowed(input);
      assertWritable(await workspacePath((await scopeOf(input)).path,path));
      const stat = await fsp.stat(path);
      if (stat.isDirectory()) throw new HttpError(400, '不接受删除目录');
      await fsp.unlink(path);
      return { removed: true, path };
    },

    async stat(input = {}) {
      const path = await this.resolveAllowed(input);
      const stat = await fsp.stat(path);
      return {
        path, kind: stat.isDirectory() ? 'directory' : kindOf(path),
        bytes: stat.size, mtimeMs: stat.mtimeMs, dir: stat.isDirectory() ? null : resolve(path, '..'),
      };
    },

    /** 相对路径一律相对 workspace；绝对路径必须在允许区内。 */
    async resolveAllowed(input = {}) {
      if (typeof input.path !== 'string' || !input.path.trim()) throw new HttpError(400, '需要 { path }');
      const scope = await scopeOf(input);
      const target = resolve(scope.path, input.path.trim());
      const canonical = await workspacePath(scope.path, target);
      return resolveWorkspace ? canonical : target;
    },

    /** 给 SSE / 未来流式下载留的钩子：区间字节流。 */
    stream(path, offset, length) {
      return createReadStream(path, { start: offset, end: offset + length - 1 });
    },

    close() { clearInterval(sweepTimer); for (const job of jobs.values()) fsp.rm(job.path, { force: true }).catch(() => {}); },
  };
  // Requests for separate uploads proceed independently. A retry of the same
  // chunk or finish must observe the previous result before touching the file.
  const writes = new Map();
  for (const method of ['chunk', 'finish', 'abort']) {
    const apply = files[method];
    files[method] = async (input = {}) => {
      const id = input.uploadId;
      const previous = writes.get(id) || Promise.resolve();
      const job = previous.catch(() => {}).then(() => apply(input));
      writes.set(id, job);
      try { return await job; }
      finally { if (writes.get(id) === job) writes.delete(id); }
    };
  }
  return files;
}

export const limits = { chunkDefault, chunkMax, readMax };
export const sepChar = sep;
