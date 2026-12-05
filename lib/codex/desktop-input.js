import { join } from 'node:path';
import { HttpError, readStoredJson, saveStoredJson } from '../store.js';
import { summaryDelta } from './activity.js';
import { selectedSkills } from './thread-tools.js';
import { nativeMessage } from './mobile-actions.js';
import { desktopTurn, resumeDesktop } from './queue.js';
import { nativeModelSettings, reportedModelSettings } from './model-settings.js';
import { isLoaded } from './desktop-live.js';

const writerConflict = error => /active writer|already being written|writer lock/i.test(error.message);

// The native queue is shared with the desktop. Only start a turn after the native
// writer lock is granted. Keep a journal of our submissions across gateway restarts.
export function desktopInput(rpc, desktop, root, notify, queueActions, sharedOwner, openSettingsClient) {
  const file = join(root, 'codex-desktop-submissions.json');
  const pending = new Map(Object.entries(readStoredJson(file) || {}));
  const owned = new Map(), locks = new Map();
  let stopped = false;
  const save = () => saveStoredJson(file, Object.fromEntries(pending));
  const nativeId = id => id.slice('session-codex-'.length);
  const serial = (id, work) => {
    const next = (locks.get(id) || Promise.resolve()).catch(() => {}).then(work);
    locks.set(id, next);
    return next.finally(() => { if (locks.get(id) === next) locks.delete(id); });
  };
  async function queue(id) {
    return queueActions.rows(rpc, nativeId(id));
  }
  async function delivered(record, messageId) {
    for await (const turn of desktop.turns(record)) {
      if (turn.items.some(i => i.type === 'userMessage' && i.clientId === messageId)) return true;
    }
    return false;
  }
  async function release(id) {
    if (!owned.has(id)) return;
    await rpc.call('thread/unsubscribe', { threadId: nativeId(id) });
    owned.delete(id);
  }
  async function claim(id) {
    if (owned.has(id)) return true;
    try {
      // This private writer borrows a desktop chat just for the phone turn.
      // Let its last unsubscribe hand the thread straight back to the desktop.
      const settings = await rpc.call('thread/resume', {threadId:nativeId(id),excludeTurns:true,
        config:{thread_unload_delay_secs:0}});
      const {thread} = settings;
      if (thread.id !== nativeId(id)) throw new Error('Codex 恢复了不同的会话');
      owned.set(id, { id, turn: null, draft: '', modelSettings:reportedModelSettings(settings) });
      return true;
    } catch (error) {
      if (writerConflict(error)) return false;
      throw error;
    }
  }
  async function advance(id, record) {
    if (stopped || owned.get(id)?.turn) return;
    record ??= await desktop.get(id);
    if (record.archived) { await release(id); return; }
    const rows = await queue(id);
    const ours = [...pending].filter(([,e]) => e.id === id);
    let dirty = false;
    for (const [key,e] of ours) {
      if (rows.some(r => r.clientUserMessageId === e.messageId)) continue;
      if (!e.accepted && !await delivered(record, e.messageId)) continue;
      pending.delete(key);
      dirty = true;
    }
    if (dirty) save();
    const first = rows[0];
    if (!first || !pending.has(id + '/' + first.clientUserMessageId)) {
      if (!owned.get(id)?.turn) await release(id);
      return;
    }
    if (queueActions.held(nativeId(id),first.id)) return;
    const selection = pending.get(id + '/' + first.clientUserMessageId)?.selection;
    const start = async client => {
      if (selection) await client.call('thread/settings/update',{threadId:nativeId(id),...nativeModelSettings(selection)});
      return client.call('thread/queue/start',{threadId:nativeId(id),queuedSubmissionId:first.id});
    };
    const shared = await sharedOwner(nativeId(id), async client => {
      if (!await desktopTurn(client,nativeId(id))) {
        const [next] = await queueActions.rows(client,nativeId(id));
        if (next?.id === first.id && !queueActions.held(nativeId(id),next.id))
          await start(client);
      }
      return true;
    });
    if (shared) return;
    if (!await claim(id)) return;
    const state = owned.get(id);
    if (state.turn) return;
    try {
      const {turn} = await start(rpc);
      if (state.finished !== turn.id) state.turn = turn.id;
    } catch (error) {
      // Another client may have started or withdrawn the item after our queue read.
      if (!/active turn|not found|no queued|already|in progress/i.test(error.message)) throw error;
    }
  }
  function retry(id) {
    if (!stopped && !locks.has(id)) void serial(id, () => advance(id)).catch(() => {});
  }
  const timer = setInterval(() => {
    for (const id of new Set([...owned.keys(), ...[...pending.values()].map(e => e.id)])) retry(id);
  }, 3000);
  timer.unref();
  rpc.on('disconnect', () => owned.clear());
  rpc.on('notification', (method, p) => {
    const id = 'session-codex-' + p.threadId;
    const state = owned.get(id);
    if (!state) return;
    if (method === 'thread/settings/updated') state.modelSettings = reportedModelSettings(p.threadSettings);
    else if (method === 'turn/started') { state.turn = p.turn.id; state.draft = ''; state.draftPhase = null; state.summary = null; state.steps = new Map(); }
    else if (method === 'item/started' && p.item.type === 'agentMessage') state.draftPhase=p.item.phase;
    else if (method === 'item/agentMessage/delta') state.draft += p.delta;
    else if (method === 'item/reasoning/summaryTextDelta') summaryDelta(state, p);
    else if (method === 'item/completed' && p.item.type === 'agentMessage') {state.draft = ''; state.draftPhase=null;}
    else if (method === 'item/completed' && state.summary?.itemId === p.item.id) state.summary = null;
    else if (method === 'turn/completed') {
      state.finished = p.turn.id; state.turn = null; state.draft = ''; state.summary = null;
      if (['completed','failed'].includes(p.turn.status)) notify({
        sessionId: id, tag: 'codex-' + p.turn.id, title: 'Codex 会话有新回复', body: '打开原会话查看本轮结果',
      });
      retry(id);
    }
  });
  return {
    busy: () => locks.size > 0 || [...owned.values()].some(s => s.turn),
    state: id => owned.get(id),
    selectModel(id, selection) {
      return serial(id, async () => {
        if ((await desktop.get(id)).archived) throw new HttpError(409,'请先取消归档');
        const threadId = nativeId(id);
        const params = {threadId, ...nativeModelSettings(selection)};
        const update = async client => {
          try {
            await client.call('thread/settings/update',params);
            return true;
          } catch (error) {
            // The writer can unload the thread between loaded/list and update.
            if (error.rpcCode !== undefined && /thread not found/i.test(error.message)) return false;
            throw error;
          }
        };
        if (await sharedOwner(threadId,update)) return;
        if (await isLoaded(rpc,threadId) && await update(rpc)) return;

        // Unsubscribing from a long-lived server leaves the native writer in
        // its inactivity grace period. Finish this isolated writer before ACK.
        const client = openSettingsClient();
        try {
          await resumeDesktop(client,threadId);
          await client.call('thread/settings/update',params);
        } catch (error) {
          if (writerConflict(error)) throw new HttpError(409,'这条会话已在独立的 Codex 窗口打开。可在该窗口切换模型，或通过 Codex Mobile 打开桌面后再同步。');
          throw error;
        } finally {
          await client.close();
        }
      });
    },
    withWriter(id, work) {
      return serial(id,async()=>{
        if (!await claim(id)) throw new HttpError(409,'这轮会话由独立桌面窗口使用，请从 Codex Mobile 启动桌面后再操作');
        try {
          return await work(rpc);
        } finally {
          const state = owned.get(id);
          if (state && !state.turn) {
            // Some native actions return before turn/started is delivered. Keep their
            // writer until the terminal event, including when the UI closes immediately.
            const current = await desktopTurn(rpc,nativeId(id)).catch(() => null);
            if (current && !state.turn && state.finished !== current) state.turn = current;
            if (!state.turn) await release(id);
          }
        }
      });
    },
    async queued(id, access) {
      return queueActions.view(await queue(id),{threadId:nativeId(id),...access});
    },
    change(id, itemId, action) {
      return serial(id, async () => {
        const record = await desktop.get(id);
        if (record.archived) throw new HttpError(409,'已归档会话的队列仅供查看');
        const thread = nativeId(id);
        const shared = await sharedOwner(thread, client => queueActions.change(client,thread,itemId,action,() => desktopTurn(client,thread),record.cwd));
        if (shared) return shared;
        return queueActions.change(rpc,thread,itemId,action,async () => {
          if (!await claim(id)) throw new HttpError(409,'这轮由独立桌面窗口控制，消息仍在队列中');
          return desktopTurn(rpc,thread);
        },record.cwd);
      });
    },
    async delivery(id, messageId) {
      const record = await desktop.get(id);
      const journal = pending.get(id + '/' + messageId);
      if (journal?.accepted || (await queue(id)).some(row => row.clientUserMessageId === messageId) ||
          await delivered(record, messageId)) return true;
      if (journal) throw new HttpError(409, '这条消息的投递结果还在核对中');
      return false;
    },
    async send(id, text, messageId, mode, images = [], draft,skills,expectedTurn,chosen,savedTier) {
      return serial(id, async () => {
        const record = await desktop.get(id);
        if (record.archived) throw new HttpError(409, '请先在 Codex 取消归档，再继续这条会话');
        const key = id + '/' + messageId;
        if (pending.has(key)) {
          if (await this.delivery(id, messageId)) return;
          throw new HttpError(409, '请先核对这条消息的状态');
        }
        const threadId = nativeId(id);
        const skillParts=await selectedSkills(rpc,record.cwd,skills);
        const message = draft ? queueActions.drafts.submission(threadId,draft,text,[...nativeMessage('',images),...skillParts]) : {input:[...nativeMessage(text,images),...skillParts]};
        const params = { threadId, ...message, clientUserMessageId:messageId };
        pending.set(key, { id, messageId, accepted: false, ...(chosen ? {selection:chosen} : {}) }); save();
        async function submit(client, turnId, canStart) {
          if (mode === 'steer') {
            if (!turnId || (expectedTurn && expectedTurn!==turnId)) throw new HttpError(409,'原轮次已结束或由独立桌面窗口控制');
            await client.call('turn/steer',{...params,expectedTurnId:turnId});
          } else if (canStart && !turnId && !(await queueActions.rows(client,params.threadId)).length) {
            const fallback = client === rpc && savedTier?.model === record.model ? savedTier : undefined;
            const {turn} = await client.call('turn/start',{...params,...nativeModelSettings(chosen || fallback)});
            const owner = owned.get(id);
            if (client === rpc && owner && owner.finished !== turn.id) owner.turn = turn.id;
          } else {
            if (chosen) {
              if (client === rpc && !owned.has(id)) {
                // No native input was submitted. Let the outbox retry the same ID and selection.
                pending.delete(key);
                save();
                throw new HttpError(425,'正在等待桌面释放会话，手机会按所选模型和速度重试');
              }
              await client.call('thread/settings/update',{threadId,...nativeModelSettings(chosen)});
            }
            await client.call('thread/queue/add',params);
          }
          return true;
        }
        try {
          const shared = await sharedOwner(params.threadId, async client => {
            const thread = await resumeDesktop(client,params.threadId);
            const turn = mode === 'steer' ? await desktopTurn(client,params.threadId,thread) : null;
            return submit(client,turn,thread.status.type === 'idle');
          });
          if (!shared) {
            const owner = await claim(id);
            await submit(rpc,owned.get(id)?.turn,owner);
          }
        }
        catch (error) { if (error.rpcCode !== undefined || error.status === 409) { pending.delete(key); save(); } throw error; }
        pending.get(key).accepted = true; save();
      });
    },
    close() { stopped = true; clearInterval(timer); },
  };
}
