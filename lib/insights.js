import { basename } from 'node:path';
import { HttpError } from './store.js';

const textOf = (content) =>
  (content || [])
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
const display = (value) =>
  typeof value === 'string'
    ? value
    : JSON.stringify(
        value ?? '',
        (key, val) =>
          /^(?:authorization|api[_-]?key|password|access[_-]?token|secret)$/i.test(key) ? '[已隐藏]' : val,
        2
      );
const clip = (v, n) => String(v || '').slice(0, n);
function links(body) {
  return Array.from(body.matchAll(/!?\[([^\]]*)\]\((?:<([^>]+)>|([^\s)]+))\)/g), (m) => ({
    label: m[1],
    path: m[2] || m[3],
    image: m[0].startsWith('!'),
  }));
}
export function sessionFacts(events) {
  const steps = [],
    changes = [],
    artifacts = new Map(),
    sources = new Map(),
    calls = new Map(),
    edits = [];
  let turn = null,
    lastStop = null,
    lastStep = null,
    lastTool = null;
  for (const event of events) {
    const { seq, type, data, time } = event;
    if (type === 'turn/start') {
      turn = data.turn;
      lastStep = null;
      lastTool = null;
    }
    if (type === 'step/start') lastStep = data.step;
    if (type === 'turn/end') {
      lastStop = {
        turn: data.turn,
        step: lastStep,
        tool: lastTool?.name,
        toolFinished: !!lastTool?.end,
        reason: data.reason?.kind,
        at: time,
      };
    }
    const step = (kind, label) => steps.push({ seq, turn, kind, label, time });
    if (['turn/start', 'step/start', 'step/end', 'turn/end'].includes(type))
      step(type, type === 'turn/end' ? data.reason?.kind : '');
    if (type === 'deliverables/presented')
      for (const file of data.files || []) {
        if (file.path)
          artifacts.set(file.path, {
            path: file.path,
            label: file.title || basename(file.path),
            turn: data.turn,
          });
      }
    if (type === 'workspace/changes') changes.push({ seq, turn: data.turn });
    if (type === 'assistant/message') {
      const parts = data.message?.content || [];
      for (const block of parts.filter((b) => b.type === 'tool-call')) {
        const call = {
          seq,
          turn,
          callId: block.id || block.callId,
          name: block.name,
          args: block.arguments,
          time,
        };
        lastTool = call;
        calls.set(call.callId, call);
        steps.push({ seq, turn, kind: 'tool', name: call.name, callId: call.callId, time });
      }
      for (const link of links(textOf(parts))) {
        if (/^https?:\/\//i.test(link.path))
          sources.set(link.path, { url: link.path, label: link.label || link.path, seq, turn });
        else if (
          !/^[a-z][a-z\d+.-]*:/i.test(link.path) &&
          !link.path.startsWith('//') &&
          !link.path.startsWith('#')
        ) {
          sources.set(link.path, { path: link.path, label: link.label || basename(link.path), seq, turn });
          if (link.image)
            artifacts.set(link.path, {
              path: link.path,
              label: link.label || basename(link.path),
              image: true,
              turn,
            });
        }
      }
    }
    if (type === 'tool/result') {
      const msg = data.message || {},
        call = calls.get(msg.source?.callId);
      if (call) {
        call.output = textOf(msg.content);
        call.end = time;
        call.error = !!(data.error || msg.isError);
        const args = call.args;
        if (
          !call.error &&
          ['edit', 'edit_file', 'replace'].includes(call.name) &&
          args &&
          typeof args === 'object'
        ) {
          const path = args.file_path || args.path,
            before = args.old_string ?? args.oldText,
            after = args.new_string ?? args.newText;
          if (typeof path === 'string' && typeof before === 'string' && typeof after === 'string')
            edits.push({
              turn: call.turn,
              seq: call.seq,
              path,
              before: clip(before, 32000),
              after: clip(after, 32000),
            });
        }
      }
    }
  }
  return {
    steps,
    changes,
    edits,
    artifacts: [...artifacts.values()],
    sources: [...sources.values()],
    calls,
    lastStop,
  };
}
export async function inspectSession(ctx, session, operation, data) {
  const observed = await ctx.get('sessionController').inspect(session);
  if (!Array.isArray(observed?.events)) throw new HttpError(404, '会话不存在');
  const facts = sessionFacts(observed.events);
  if (operation === 'artifacts') return { workspace: observed.meta?.cwd, items: facts.artifacts };
  if (operation === 'sources') return { workspace: observed.meta?.cwd, items: facts.sources };
  if (operation === 'step') {
    const item = facts.calls.get(data.callId);
    if (!item) throw new HttpError(404, '没有这次工具调用的记录');
    return {
      name: item.name,
      turn: item.turn,
      args: clip(display(item.args), 64000),
      output: clip(item.output, 64000),
      truncated: display(item.args).length > 64000 || (item.output?.length || 0) > 64000,
      error: item.error,
      start: item.time,
      end: item.end,
    };
  }
  if (operation === 'changes') {
    const service = ctx.get('workspaceChanges');
    if (data.index !== undefined) {
      if (!Number.isInteger(data.index) || !facts.changes.some((c) => c.seq === data.seq))
        throw new HttpError(400, '变更位置无效');
      const result = await service?.diff(session, data.seq, data.index, AbortSignal.timeout(15000));
      if (!result) throw new HttpError(404, '宿主已释放这次文件差异');
      return result;
    }
    const files = facts.changes.flatMap((c) =>
      (service?.summary(session, c.seq)?.files || []).map((f, index) => ({
        seq: c.seq,
        turn: c.turn,
        index,
        path: f.path,
        added: f.added,
        deleted: f.deleted,
      }))
    );
    return { files, edits: facts.edits, recordedTurns: facts.changes.length };
  }
  const list = facts.steps.filter((s) => data.beforeSeq === undefined || s.seq < data.beforeSeq);
  const boundary = list.at(-80)?.seq;
  return {
    items: boundary === undefined ? list : list.filter((s) => s.seq >= boundary),
    hasMore: boundary !== undefined && list[0]?.seq < boundary,
    lastStop: facts.lastStop,
  };
}
