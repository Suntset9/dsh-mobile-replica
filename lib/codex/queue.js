import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { HttpError, readStoredJson, saveStoredJson } from '../store.js';
import { pages } from './desktop-history.js';
import { rich, editInput } from './queue-input.js';
import { queueDrafts } from './queue-drafts.js';
import { readableReply } from './questions.js';
import { codexUserText, desktopFilePrompt } from '../../public/codex-message.js';

const stale = () => new HttpError(409, '这条排队消息已改变，请查看最新队列');
export const queueRevision = row => createHash('sha256').update(JSON.stringify([row.clientUserMessageId, row.input, row.responsesapiClientMetadata])).digest('base64url');
export async function nativeQueue(rpc, threadId) {
  const rows = [];
  for await (const row of pages(rpc, 'thread/queue/list', {threadId, limit:100})) rows.push(row);
  return rows;
}

export async function resumeDesktop(rpc, threadId, onSettings) {
  const result = await rpc.call('thread/resume', {threadId, excludeTurns:true});
  const {thread} = result;
  if (thread.id !== threadId) throw stale();
  onSettings?.(result);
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
  const drafts = queueDrafts(root);
  const file = join(root, 'codex-queue-steers.json');
  const claims = new Map(Object.entries(readStoredJson(file) || {}));
  const save = () => saveStoredJson(file, Object.fromEntries(claims));
  const key = (threadId, id) => threadId + '/' + id;
  const forget = k => { if (claims.delete(k)) save(); };

  async function reconcile(rpc, threadId, rows) {
    for (const [k, c] of claims) {
      if (c.threadId !== threadId || c.inFlight) continue;
      const row = rows.find(r => r.id === c.id);
      if (!row || queueRevision(row) !== c.revision) { forget(k); continue; }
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
    drafts,
    held: (threadId, id) => claims.has(key(threadId,id)),
    view(rows, {threadId, turnId, canGuide=true, readOnly=false}) {
      return rows.map(row => {
        const held = claims.has(key(threadId,row.id));
        const parts = row.input.filter(i => i.type === 'text');
        const editParts = parts.map(p => desktopFilePrompt(p.text)?.request ?? p.text);
        return {id:row.id, engine:'codex', allowReorder:true, revision:queueRevision(row), turnId:turnId || null,
          target:canGuide && !held ? 'next-turn' : 'waiting', readOnly, pendingGuide:held, hasAttachments:rich(row),
          editParts:editParts.length ? editParts : [''],
          text:parts.map(p => readableReply(codexUserText(p.text))).join('\n')};
      });
    },
    async change(rpc, threadId, id, action, getTurn, cwd) {
      if (action.kind === 'discardDraft') {
        drafts.discard(threadId,action.device,action.draftId);
        return {ok:true};
      }
      let capture;
      if (action.kind === 'take') {
        capture = drafts.find(threadId,action.device,action.draftId);
        if (capture && (capture.itemId !== id || capture.revision !== action.revision)) throw stale();
        if (capture?.ready) return drafts.view(capture);
      }
      const rows = await this.rows(rpc, threadId);
      let row = rows.find(r => r.id === id);
      if (!row && capture) {
        // A lost native delete acknowledgement can leave a saved snapshot. Check
        // delivery before returning it and leave any resubmission to the user.
        const {thread} = await rpc.call('thread/read',{threadId,includeTurns:true});
        if (!thread.turns.some(t => t.items.some(i => i.type === 'userMessage' && i.clientId === capture.clientId))) {
          return {...drafts.confirm(threadId,action,capture),notice:'原消息已离队。请核对会话后再发送。'};
        }
        drafts.discard(threadId,action.device,action.draftId);
      }
      if (!row || (action.revision && queueRevision(row) !== action.revision)) throw stale();
      const k = key(threadId,id);
      if (claims.has(k) && (action.kind !== 'remove' || claims.get(k).inFlight)) throw new HttpError(409,'Codex 正在核对这条引导');
      const params = {threadId, queuedSubmissionId:id};
      if (action.kind === 'take') {
        capture ??= await drafts.capture(threadId,action,id,row,cwd);
        const latest = (await nativeQueue(rpc,threadId)).find(r => r.id === id);
        if (!latest || queueRevision(latest) !== action.revision || !(await rpc.call('thread/queue/delete',params)).deleted) {
          drafts.discard(threadId,action.device,action.draftId);
          throw stale();
        }
        return drafts.confirm(threadId,action,capture);
      } else if (action.kind === 'move') {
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
        const original = queueRevision(row);
        row = (await nativeQueue(rpc,threadId)).find(r => r.id === id);
        if (!row || queueRevision(row) !== original) throw stale();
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
