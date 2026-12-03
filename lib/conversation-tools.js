import { createWriteStream } from 'node:fs';
import { mkdtemp, open, opendir, link, unlink, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, basename, join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { runtimeRequire } from './desktop-model.js';
import { workspacePath } from './workspace.js';
import { HttpError } from './store.js';

const runtime = runtimeRequire();
const ignored = new Set(['node_modules', 'vendor', 'dist', '.git', '.dsh', '.local']);
export async function draftFiles(root, query) {
  const folders = [''],
    found = [];
  let visited = 0;
  for (const dir of folders) {
    let handle;
    try {
      handle = await opendir(join(root, dir));
    } catch {
      continue;
    }
    for await (const entry of handle) {
      if (++visited > 12000 || found.length >= 40) return found;
      if (entry.name.startsWith('.') || ignored.has(entry.name) || entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) folders.push(path);
      if (path.toLowerCase().includes(query.toLowerCase()))
        found.push({ label: path, insert: '@' + path, kind: 'file' });
    }
  }
  return found;
}

export async function references(ctx, invoke, d, root) {
  if (typeof d.query !== 'string' || d.query.length > 200) throw new HttpError(400, '引用关键词过长');
  const query = d.query,
    args = { agentId: d.session, query };
  const files = d.session
    ? invoke('fileReferences', 'list', args)
        .then((rows) =>
          rows
            .filter((r) => r.path)
            .slice(0, 40)
            .map((r) => ({ kind: 'file', label: r.path, insert: '@' + r.path }))
        )
        .catch(() => draftFiles(root, query))
    : draftFiles(root, query);
  async function sessionRows() {
    if (d.session) {
      try {
        return (await invoke('sessionReferenceResolver', 'candidates', args))
          .filter((r) => r.mention)
          .map((r) => ({
            kind: 'session',
            label: r.displayTitle || r.label || r.sessionId,
            insert: r.mention,
          }))
          .slice(0, 40);
      } catch {
        /* Older hosts can still format references from the native session directory. */
      }
    }
    if (!ctx.get('sessionReferenceResolver')) return [];
    const { formatSessionReferenceMention } = runtime('@deepseek-ai/dsh-session-reference');
    const result = await invoke('session', 'list', { _request: {} });
    return (result.items || result)
      .filter((r) => r.sessionId !== d.session && !r.blank && r.origin !== 'subagent')
      .map((r) => ({
        sessionId: r.sessionId,
        label: r.projections?.values?.title || r.title || r.sessionId,
      }))
      .filter((r) => (r.label + ' ' + r.sessionId).toLowerCase().includes(query.toLowerCase()))
      .slice(0, 40)
      .map((r) => ({ kind: 'session', label: r.label, insert: formatSessionReferenceMention(r) }));
  }
  const [fileRows, chats] = await Promise.all([files, sessionRows()]);
  return { files: fileRows, sessions: chats };
}

export function workflows(events) {
  const runs = new Map();
  for (const { type, data: d } of events) {
    if (type === 'turn/end') {
      for (const run of runs.values())
        if (run.status === '运行中') {
          run.status = '已中断';
          for (const phase of run.phases)
            for (const member of phase.members) if (member.status === '运行中') member.status = '已中断';
        }
      continue;
    }
    if (!type.startsWith('tool-workflow/') || d.runId == null) continue;
    if (type === 'tool-workflow/run-start')
      runs.set(d.runId, { id: d.runId, name: d.name || String(d.runId), status: '运行中', phases: [] });
    const run = runs.get(d.runId);
    if (!run) continue;
    if (type === 'tool-workflow/agent-start') {
      const name = d.phase || '成员';
      let phase = run.phases.find((p) => p.name === name);
      if (!phase) {
        phase = { name, members: [] };
        run.phases.push(phase);
      }
      phase.members.push({ seq: d.seq, label: d.label || String(d.seq), status: '运行中' });
    }
    const outcome =
      { completed: '完成', failed: '失败', error: '失败', cancelled: '已取消' }[
        d.outcome || d.stopReason
      ] || '未知';
    if (type === 'tool-workflow/agent-end') {
      const member = run.phases.flatMap((p) => p.members).find((m) => m.seq === d.seq);
      if (member) member.status = outcome;
    }
    if (type === 'tool-workflow/run-end') run.status = outcome;
  }
  return [...runs.values()].reverse();
}

export async function saveReply(log, d, root, store) {
  const event = log?.events?.find((e) => e.seq === d.seq && e.type === 'assistant/message');
  const text = event?.data?.message?.content
    ?.filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('');
  if (!text) throw new HttpError(404, '这条回复没有可保存的正文');
  const path = d.path;
  if (
    typeof path !== 'string' ||
    !path.trim() ||
    isAbsolute(path) ||
    path.split('/').some((p) => !p || p === '..' || p === '.') ||
    /[\\\u0000-\u001f]/.test(path) ||
    !/\.(md|txt)$/i.test(path)
  )
    throw new HttpError(400, '请输入项目内的 .md 或 .txt 相对路径');
  const dir = await workspacePath(root, dirname(path)),
    target = join(dir, basename(path));
  store.assertWritable(target);
  const temp = join(dir, '.reply-' + randomUUID());
  const fd = await open(temp, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(text);
    } finally {
      await fd.close();
    }
    await link(temp, target);
  } catch (e) {
    if (e.code === 'EEXIST') throw new HttpError(409, '已有同名文件，请换一个名字');
    throw e;
  } finally {
    await unlink(temp).catch(() => {});
  }
  return { path };
}

// Each download holds a fixed snapshot. The phone reads bounded encrypted chunks, including on iOS.
export function sessionExports(ctx) {
  const jobs = new Map();
  async function remove(id) {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    clearTimeout(job.timer);
    job.abort.abort();
    if (job.dir) await rm(job.dir, { recursive: true, force: true });
  }
  ctx.on?.('dispose', () => Promise.all([...jobs.keys()].map(remove)));
  return async function archive(op, d, device) {
    if (op === 'export-start') {
      if (typeof d.session !== 'string' || !/^[\w-]{1,100}$/.test(d.session))
        throw new HttpError(400, '会话编号无效');
      if (jobs.size >= 4 || [...jobs.values()].some((j) => j.device === device))
        throw new HttpError(429, '请等待当前下载结束');
      const lib = runtime('@deepseek-ai/dsh-session-log-export'),
        deps = lib.sessionLogExportDeps(ctx);
      if (!deps.sessionPersistence || !deps.sessionQuery || !deps.attachments)
        throw new HttpError(501, '宿主未加载会话日志导出');
      const id = randomUUID(),
        abort = new AbortController(),
        job = { device, abort };
      jobs.set(id, job);
      job.timer = setTimeout(() => void remove(id), 180000).unref();
      try {
        job.dir = await mkdtemp(join(tmpdir(), 'replica-export-'));
        await lib.flushLiveSessionLog(deps, d.session, abort.signal);
        const log = await lib.readSessionLogText(deps.sessionPersistence, d.session, abort.signal);
        if (log === undefined) throw new HttpError(404, '会话不存在');
        const stream = lib.streamSessionLogZip(deps, log, d.session, true, 3, abort.signal);
        let bytes = 0;
        const limit = new Transform({
          transform(chunk, _encoding, done) {
            bytes += chunk.length;
            done(bytes > 256 * 1024 * 1024 ? new HttpError(413, '日志压缩包超过 256 MB') : null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(stream),
          limit,
          createWriteStream(join(job.dir, 'archive'), { flags: 'wx', mode: 0o600 }),
          { signal: abort.signal }
        );
        job.bytes = bytes;
        return { id, bytes, name: lib.sessionLogZipFilename(d.session) };
      } catch (e) {
        await remove(id);
        throw e;
      }
    }
    const job = jobs.get(d.id);
    if (!job || job.device !== device) throw new HttpError(404, '下载已过期');
    if (op === 'export-finish') {
      await remove(d.id);
      return { ok: true };
    }
    if (!Number.isSafeInteger(d.offset) || d.offset < 0 || d.offset >= job.bytes)
      throw new HttpError(400, '下载位置无效');
    job.timer.refresh();
    const buf = Buffer.alloc(Math.min(256 * 1024, job.bytes - d.offset)),
      fd = await open(join(job.dir, 'archive'), 'r');
    try {
      const { bytesRead } = await fd.read(buf, 0, buf.length, d.offset);
      return { data: buf.subarray(0, bytesRead).toString('base64') };
    } finally {
      await fd.close();
    }
  };
}
