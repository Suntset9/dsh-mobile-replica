import { runtimeRequire } from './desktop-model.js';
import { HttpError } from './store.js';

const categories = new Set(['task-result', 'instruction-following', 'product-interaction', 'service-stability', 'resource-cost', 'security-privacy-permission', 'other']);
const plain = content => Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text).join('') : '';
const validSeq = n => Number.isSafeInteger(n) && n >= 0;
const turnEvents = new Set(['turn/start', 'turn/end', 'step/start', 'step/end', 'assistant/message', 'assistant/attempt', 'llm/retry', 'llm/retry-started']);
let meter;
try { meter = runtimeRequire()('@deepseek-ai/dsh-token-meter/client').deriveTurnTokenUsage; } catch { /* Optional host package. */ }

function newIndex() { return { cursor: -1, current: null, bySeq: new Map(), ratings: new Map() }; }
function collect(index, event, session) {
  const { type, data, seq, time } = event;
  if (!data || !validSeq(seq) || seq <= index.cursor) return;
  index.cursor = seq;
  if (type === 'feedback/message-put' && data.sessionId === session) index.ratings.set(data.item.messageId, data.item);
  if (type === 'feedback/message-delete' && data.sessionId === session) index.ratings.delete(data.messageId);
  if (type === 'turn/start') index.current = { turn: data.turn, start: seq, events: [], lastContent: -1 };
  const turn = index.current;
  if (!turn) return;
  if (turnEvents.has(type)) {
    // Only the usage chunk and model identity are needed by the native meter.
    let sample = data;
    if (type.startsWith('assistant/')) sample = { turn: data.turn, step: data.step, usage: data.usage,
      stream: Array.isArray(data.stream) ? data.stream.filter(record => record?.type === 'chunk' && record.chunk?.type === 'usage') : [],
      message: { source: data.message?.source || {} } };
    turn.events.push({ type, data: sample });
  }
  if (type === 'assistant/message' && (event.surfaceOp === undefined || event.surfaceOp === 'append')) {
    turn.lastContent = seq;
    if (plain(data.message?.content).trim()) turn.closing = { seq, time, messageId: data.message.id };
  }
  if (type === 'tool/call' || type === 'tool/result' && event.surfaceOp === 'append' || type === 'llm/retry' ||
      type === 'user/message' && data.source?.kind === 'user' || type === 'turn/end' && data.reason?.kind === 'error') turn.lastContent = seq;
  if (type !== 'turn/end') return;
  if (turn.closing && data.turn === turn.turn) {
    const summary = { ...turn.closing, turn: turn.turn, start: turn.start, end: seq,
      branchSeq: turn.lastContent === turn.closing.seq ? seq : null };
    try {
      const usage = meter?.(turn.events);
      if (usage && Number.isFinite(usage.totalTokens)) summary.usage = usage;
    } catch { /* Older histories may lack usage fields required by this host's meter. */ }
    index.bySeq.set(summary.seq, summary);
  }
  index.current = null;
}

export function turnActions(ctx) {
  const cached = new Map();
  const inspect = async session => {
    const log = await ctx.get('sessionController').inspect(session);
    if (!Array.isArray(log?.events)) throw new HttpError(404, '会话不存在');
    return log.events;
  };
  ctx.on?.('session/event', (owner, event) => {
    const session = owner.id || owner.header?.id, entry = cached.get(session);
    if (!entry) return;
    if (!entry.index) { entry.pending.push(event); return; }
    if (event.seq > entry.index.cursor + 1) { cached.delete(session); return; }
    collect(entry.index, event, session);
  }, { global: true });
  // Cold feedback edits also notify here, without requiring the session to be running.
  ctx.on?.('feedback/committed', record => cached.delete(record.meta?.id), { global: true });
  async function read(session) {
    let entry = cached.get(session);
    if (entry) return entry.ready;
    entry = { pending: [] }; cached.set(session, entry);
    if (cached.size > 4) cached.delete(cached.keys().next().value);
    entry.ready = (async () => {
      const events = await inspect(session), index = newIndex();
      for (const event of events) collect(index, event, session);
      for (const event of entry.pending) collect(index, event, session);
      entry.pending = null; entry.index = index; return index;
    })();
    try { return await entry.ready; }
    catch (error) { if (cached.get(session) === entry) cached.delete(session); throw error; }
  }
  return async (op, session, d) => {
    const feedback = ctx.get('messageFeedback');
    if (op === 'turns') {
      if (!Array.isArray(d.seqs) || d.seqs.length > 100 || !d.seqs.every(validSeq)) throw new HttpError(400, '回复位置无效');
      const index = await read(session);
      const items = [...new Set(d.seqs)].map(seq => index.bySeq.get(seq)).filter(Boolean).map(turn => ({
        ...turn, feedback: index.ratings.get(turn.messageId) || null,
      }));
      return { items, feedbackAvailable: !!feedback };
    }
    if (!validSeq(d.seq)) throw new HttpError(400, '回复位置无效');
    const index = await read(session), turn = index.bySeq.get(d.seq);
    if (!turn) throw new HttpError(404, '这条消息没有已完成的回复');
    if (op === 'turn-context') {
      const all = await inspect(session);
      // A turn trigger can be appended immediately before turn/start. Use the real log boundaries.
      const first = all.findIndex(e => e.seq === turn.start), end = all.findIndex(e => e.seq === turn.end);
      if (first < 0 || end < first) throw new HttpError(404, '本轮记录已变更');
      let start = first;
      while (start > 0 && all[start - 1].type !== 'turn/end') start--;
      const rows = [];
      for (let i = start; i <= end; i++) {
        const { type, data, seq } = all[i];
        if (type === 'user/message' && data.source?.kind === 'user') rows.push({ seq, label: '用户输入', text: plain(data.content) || '附件' });
        if (type === 'step/start') rows.push({ seq, label: '步骤 ' + data.step, text: '' });
        if (type === 'assistant/message') {
          for (const part of data.message?.content || []) {
            if (part.type === 'text' && part.text) rows.push({ seq, label: '助手回复', text: part.text });
            if (part.type === 'tool-call') rows.push({ seq, label: '工具调用', text: part.name });
          }
        }
        if (type === 'tool/result') rows.push({ seq, label: '工具结果', text: plain(data.message?.content) });
        if (type === 'request/header' && data.model) rows.push({ seq, label: '请求模型', text: [data.provider, data.model].filter(v => typeof v === 'string').join(' / ') });
      }
      const offset = d.offset ?? 0;
      if (!validSeq(offset)) throw new HttpError(400, '上下文位置无效');
      return { turn: turn.turn, rows: rows.slice(offset, offset + 36).map(row => ({ ...row, text: String(row.text || '').slice(0, 2000), truncated: row.text?.length > 2000 })),
        next: offset + 36 < rows.length ? offset + 36 : null };
    }
    if (!feedback || !turn.messageId) throw new HttpError(501, '宿主未提供此回复的反馈功能');
    if (d.ifVersion !== null && (typeof d.ifVersion !== 'string' || d.ifVersion.length > 100)) throw new HttpError(400, '缺少反馈版本');
    const request = { sessionId: session, messageId: turn.messageId, ifVersion: d.ifVersion };
    if (![null,'positive','negative'].includes(d.rating) || (d.category != null && !categories.has(d.category)) ||
        (d.note != null && (typeof d.note !== 'string' || d.note.length > 4000))) throw new HttpError(400, '反馈内容无效');
    const result = d.rating === null ? await feedback.delete(request) : await feedback.put({
      ...request, rating: d.rating, ...(d.category ? { category: d.category } : {}), ...(d.note?.trim() ? { note: d.note.trim() } : {})
    });
    cached.delete(session);
    if (!result.ok) {
      if (result.error.code === 'version-conflict') throw new HttpError(409, '这条反馈已在另一端更改，请核对后重试');
      throw new HttpError(result.error.code.includes('not-found') ? 404 : 400, '宿主未保存反馈：' + result.error.code);
    }
    return { feedback: d.rating === null ? null : result.value };
  };
}
