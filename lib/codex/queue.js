import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { HttpError, readStoredJson, saveStoredJson } from '../store.js';
import { pages } from './desktop-history.js';
import { readableReply } from './questions.js';
import { codexUserText, desktopFilePrompt } from '../../public/codex-message.js';

const stale = () => new HttpError(409, '这条排队消息已改变，请查看最新队列');
const revision = row => createHash('sha256').update(JSON.stringify([row.clientUserMessageId, row.input, row.responsesapiClientMetadata])).digest('base64url');
const rich = row => row.input.some(i => i.type !== 'text' || i.text_elements?.length || i.textElements?.length);

// Desktop references use UTF-8 byte ranges. An unchanged placeholder should
// follow its text when a Chinese caption is edited before or after it.
function editedSpans(spans, before, after) {
  const old = Buffer.from(before), next = Buffer.from(after);
  let prefix = 0, suffix = 0;
  const shared = Math.min(old.length, next.length);
  while (prefix < shared && old[prefix] === next[prefix]) prefix++;
  while (suffix < shared - prefix && old[old.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
  return spans.flatMap(span => {
    const range = span.byteRange || span.byte_range;
    if (!range) return [];
    const {start, end} = range;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > old.length || start >= end) return [];
    if (end <= prefix) return [span];
    const token = old.subarray(start, end);
    const pos = start >= old.length - suffix ? start + next.length - old.length : next.indexOf(token);
    if (pos < 0 || (start < old.length - suffix && next.lastIndexOf(token) !== pos)) return [];
    return [{...span, [span.byteRange ? 'byteRange' : 'byte_range']:{start:pos, end:pos + token.length}}];
  });
}

function editInput(row, content) {
  const previous = row.input.filter(p => p.type === 'text');
  if (!content.some(p => p.text.trim()) && !row.input.some(p => p.type !== 'text') &&
      !previous.some(p => desktopFilePrompt(p.text))) throw new HttpError(400,'请输入消息正文');
  if (!previous.length) return [...content.filter(p => p.text.length), ...row.input];
  if (content.length !== previous.length) {
    if (!rich(row) && !previous.some(p => desktopFilePrompt(p.text))) return content;
    throw stale();
  }
  let index = 0;
  return row.input.map(part => {
    if (part.type !== 'text') return part;
    const value = content[index++].text;
    const prompt = desktopFilePrompt(part.text);
    if ((prompt?.request ?? part.text) === value) return part;
    const text = (prompt?.prefix || '') + value;
    const edited = {...part, text};
    for (const key of ['text_elements', 'textElements']) {
      if (part[key]?.length) edited[key] = editedSpans(part[key], part.text, text);
    }
    return edited;
  });
}

export async function nativeQueue(rpc, threadId) {
  const rows = [];
  for await (const row of pages(rpc, 'thread/queue/list', {threadId, limit:100})) rows.push(row);
  return rows;
}

export async function resumeDesktop(rpc, threadId) {
  const {thread} = await rpc.call('thread/resume', {threadId, excludeTurns:true});
  if (thread.id !== threadId) throw stale();
  return thread;
}

// Use the writer's live turn for steering. The phone's transcript can lag.
export async function desktopTurn(rpc, threadId, thread) {
  thread ??= await resumeDesktop(rpc,threadId);
  if (thread.status.type === 'idle') return null;
  if (thread.status.type === 'active') {
    let latest;
    if (thread.historyMode === 'legacy')
      latest = (await rpc.call('thread/read',{threadId,includeTurns:true})).thread.turns.at(-1);
    else latest = (await rpc.call('thread/turns/list',{threadId,sortDirection:'desc',limit:1,itemsView:'summary'})).data[0];
    if (latest?.status === 'inProgress') return latest.id;
  }
  throw new HttpError(409, 'Codex 轮次正在切换，请稍后再试');
}

export function queueActions(root) {
  // Native steering and removing the queued copy are separate calls. Persist
  // only IDs so a reconnect can finish removal without steering the text twice.
  const file = join(root, 'codex-queue-steers.json');
  const claims = new Map(Object.entries(readStoredJson(file) || {}));
  const save = () => saveStoredJson(file, Object.fromEntries(claims));
  const key = (threadId, id) => threadId + '/' + id;
  const forget = k => { if (claims.delete(k)) save(); };

  async function reconcile(rpc, threadId, rows) {
    for (const [k, c] of claims) {
      if (c.threadId !== threadId || c.inFlight) continue;
      const row = rows.find(r => r.id === c.id);
      if (!row || revision(row) !== c.revision) { forget(k); continue; }
      if (!c.accepted) {
        const matches = item => item.type === 'userMessage' && item.clientId === row.clientUserMessageId;
        try {
          for await (const entry of pages(rpc, 'thread/items/list', {threadId, turnId:c.turnId, limit:50, sortDirection:'desc'}))
            if (matches(entry.item)) { c.accepted = true; break; }
        } catch (error) {
          if (error.rpcCode !== -32601 && !/not supported|legacy/i.test(error.message)) throw error;
          const {thread} = await rpc.call('thread/read',{threadId,includeTurns:true});
          c.accepted = thread.turns.find(t=>t.id===c.turnId)?.items.some(matches) || false;
        }
        if (c.accepted) save();
      }
      if (c.accepted) {
        await rpc.call('thread/queue/delete', {threadId, queuedSubmissionId:row.id});
        forget(k);
        rows = rows.filter(r => r.id !== row.id);
      }
    }
    return rows;
  }
  // A process that exited during a native request has an ambiguous outcome.
  for (const claim of claims.values()) delete claim.inFlight;
  return {
    async rows(rpc, threadId) { return reconcile(rpc, threadId, await nativeQueue(rpc, threadId)); },
    held: (threadId, id) => claims.has(key(threadId,id)),
    view(rows, {threadId, turnId, canGuide=true, readOnly=false}) {
      return rows.map(row => {
        const held = claims.has(key(threadId,row.id));
        const parts = row.input.filter(i => i.type === 'text');
        const editParts = parts.map(p => desktopFilePrompt(p.text)?.request ?? p.text);
        return {id:row.id, engine:'codex', allowReorder:true, revision:revision(row), turnId:turnId || null,
          target:canGuide && !held ? 'next-turn' : 'waiting', readOnly, pendingGuide:held, hasAttachments:rich(row),
          editParts:editParts.length ? editParts : [''],
          text:parts.map(p => readableReply(codexUserText(p.text))).join('\n')};
      });
    },
    async change(rpc, threadId, id, action, getTurn) {
      const rows = await this.rows(rpc, threadId);
      let row = rows.find(r => r.id === id);
      if (!row || (action.revision && revision(row) !== action.revision)) throw stale();
      const k = key(threadId,id);
      if (claims.has(k) && (action.kind !== 'remove' || claims.get(k).inFlight)) throw new HttpError(409,'Codex 正在核对这条引导');
      const params = {threadId, queuedSubmissionId:id};
      if (action.kind === 'move') {
        const ids = rows.map(r => r.id);
        const start = ids.indexOf(id), end = start + action.offset;
        if (![-1,1].includes(action.offset) || !ids[end] || ids[end] !== action.neighbor || claims.has(key(threadId, ids[end]))) throw stale();
        [ids[start], ids[end]] = [ids[end], ids[start]];
        try { await rpc.call('thread/queue/reorder', {threadId, queuedSubmissionIds: ids}); }
        catch (error) { if (/queued submission|reorder/i.test(error.message)) throw stale(); throw error; }
      } else if (action.kind === 'edit') {
        await rpc.call('thread/queue/update',{...params,input:editInput(row,action.content)});
      } else if (action.kind === 'remove') {
        if (!(await rpc.call('thread/queue/delete',params)).deleted) throw stale();
        forget(k);
      } else if (action.kind === 'steer') {
        const turnId = await getTurn();
        if (Object.hasOwn(action,'turnId') && action.turnId !== turnId) throw stale();
        const original = revision(row);
        row = (await nativeQueue(rpc,threadId)).find(r => r.id === id);
        if (!row || revision(row) !== original) throw stale();
        if (!turnId) {
          const {turn} = await rpc.call('thread/queue/start',params);
          return {turnId:turn.id, started:true};
        }
        const claim = {threadId,id,turnId,revision:original,inFlight:true};
        claims.set(k,claim);
        try { save(); } catch (error) { claims.delete(k); throw error; }
        try {
          await rpc.call('turn/steer',{threadId, expectedTurnId:turnId, clientUserMessageId:row.clientUserMessageId,
            input:row.input, ...(row.responsesapiClientMetadata ? {responsesapiClientMetadata:row.responsesapiClientMetadata} : {})});
        } catch (error) {
          if (error.rpcCode !== undefined) forget(k);
          if (error.rpcCode !== undefined && /no active turn|expected.*turn|turn.*(ended|complete|mismatch)/i.test(error.message)) throw stale();
          throw error;
        } finally { delete claim.inFlight; }
        claim.accepted = true;
        save();
        await reconcile(rpc,threadId,await nativeQueue(rpc,threadId));
      } else throw new HttpError(400,'未知队列操作');
      return {ok:true};
    },
  };
}
