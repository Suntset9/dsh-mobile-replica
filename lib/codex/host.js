import { asyncQuestions } from './async-questions.js';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { readCodexImage } from './images.js';
import { codexProgress } from './progress.js';
import { nativeApproval } from './permissions.js';
import { desktopBackground } from './background.js';
import { codexAccess, projectActions, projectActionsFor, projectReferences, sessionAction, nativeMessage } from './mobile-actions.js';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, readStoredJson, saveStoredJson } from '../store.js';
import { desktopHistory, isDesktopChat, projectFor, pages } from './desktop-history.js';
import { desktopMembership } from './desktop-projects.js';
import { desktopInput } from './desktop-input.js';
import { codexQuestions } from './questions.js';
import { codexPlans } from './plans.js';
import { queueActions, desktopTurn, resumeDesktop } from './queue.js';
import { speedTiers, nativeModelSettings, defaultModelSettings } from './model-settings.js';
import { commandDetails } from './commands.js';
import { desktopLive, observeCommand, rememberCommand } from './desktop-live.js';
import { conversationEdits } from './conversation-edits.js';
import { selectedSkills, markNativeRead } from './thread-tools.js';
import { activityRow, recordTurnActivity, summaryDelta } from './activity.js';

const actions = new Set(
  (
    'pair device/access device/restrict sessions create session/new send session/send events events/stream ' +
    'session/read session/messages session/step session/stop session/queue session/delivery session/select-model session/rename session/pin session/archive ' +
    'models workspace/list sidebar/folds routes/list question/list question/respond approval/list approval/respond push/key push/status push/test push/subscribe push/unsubscribe'
  ).split(' ').concat(Object.keys(codexAccess), projectActions, [
    'session/fork','session/search','references/search','file/list','file/read','file/stat',
    'upload/begin','upload/chunk','upload/finish','upload/abort','session/stats',
    'goal/get','goal/create','goal/edit','goal/pause','goal/resume','goal/complete','goal/clear',
  ])
);

function page(state, { limit = 80, beforeSeq, throughSeq } = {}) {
  const end = Math.min(beforeSeq ?? state.rows.length, state.rows.length);
  const start = Math.max(0, end - limit);
  const messages = state.rows.slice(start, end);
  const visible = new Set(messages.map(row => row.turnId));
  if (state.turn) visible.add(state.turn);
  return {
    messages,
    turnActivity:[...visible].map(id=>state.turns.get(id)).filter(Boolean),
    beforeSeq: start,
    cursor: throughSeq ?? state.rows.length - 1,
    hasMore: start > 0,
    busy: !!state.turn, activeTurnId:state.turn || null,
    draft: state.draft, draftPhase:state.draftPhase,
    queue: state.queue || [],
  };
}

function appendItem(state, item, at, turnId, emit = false, starting = false) {
  if (item?.type === 'userMessage' && item.clientId) state.delivered.add(item.clientId);
  const view = activityRow(item, starting, state.native, turnId);
  if (!view || (starting && !['user','tool'].includes(view.role))) return;
  const key = JSON.stringify([turnId, item.id]);
  const previous = state.items.get(key);
  if (previous?.phase === 'end' && view.phase === 'start') return;
  const row = { seq:previous?.seq ?? state.rows.length, part:0, turnId, itemId:item.id, ...view,
    at:item.completedAtMs || item.startedAtMs || previous?.at || at };
  if (previous && JSON.stringify(previous) === JSON.stringify(row)) return;
  state.items.set(key, row);
  state.rows[row.seq] = row;
  if (view.role === 'assistant') state.draft = '';
  if (emit) state.bus.emit('frame', previous ? {type:'snapshot', ...page(state)} : {type:'message', ...row});
}

function* snapshot(state) {
  const thought = state.summary?.text;
  yield {type:'snapshot', ...page(state)};
  if (thought) yield {type:'thinking', text:thought, turnId:state.turn, itemId:state.summary.itemId};
}

// A separate desktop process writes its own timeline without sending us stdio
// notifications. Poll its tail; append just the new rows when positions overlap.
function* desktopChanges(previous, next, revisions) {
  // Older PWA versions already merge tool rows by callId. Give each live revision
  // a temporary part until the next canonical snapshot compacts the preview.
  if (previous && previous.cursor === next.cursor && revisions.part < 64 &&
      previous.messages.length === next.messages.length) {
    const updates = [];
    const same = previous.messages.every((row,i) => {
      const other = next.messages[i];
      if (row.callId && row.callId === other.callId && row.brief !== other.brief &&
          JSON.stringify({...row,brief:other.brief}) === JSON.stringify(other)) {
        updates.push(other); return true;
      }
      return JSON.stringify(row) === JSON.stringify(other);
    });
    if (same && updates.length) {
      for (const row of updates) yield {type:'message',...row,part:++revisions.part,replaceStep:true};
      previous = {...previous,messages:next.messages};
    }
  }
  const newRows = previous && next.messages.filter(row => row.seq > previous.cursor);
  const overlap = previous && previous.messages.filter(row => row.seq >= next.beforeSeq);
  const existing = previous && next.messages.filter(row => row.seq <= previous.cursor);
  if (previous && JSON.stringify(previous.modelSettings) !== JSON.stringify(next.modelSettings)) yield {type:'model-changed'};
  if (!previous || (previous.messages.length && !overlap.length && next.hasMore) ||
      JSON.stringify(overlap) !== JSON.stringify(existing)) {
    revisions.part = 16;
    yield {type:'snapshot', ...next};
    if (next.summaryText) yield {type:'thinking',text:next.summaryText,turnId:next.activeTurnId,itemId:next.summaryId};
    return;
  }
  const changedTurns = JSON.stringify(previous.turnActivity) !== JSON.stringify(next.turnActivity);
  if (next.busy && (!previous.busy || previous.activeTurnId!==next.activeTurnId))
    yield {type:'working',busy:true,activeTurnId:next.activeTurnId,turnActivity:next.turnActivity};
  for (const row of newRows) yield {type:'message', ...row};
  if (next.draft !== previous.draft || next.draftPhase !== previous.draftPhase || (next.draft && newRows.some(r => r.role === 'assistant'))) {
    yield {type:'draft',text:next.draft,draftPhase:next.draftPhase,turnId:next.activeTurnId};
  }
  if (next.summaryText && (next.summaryId !== previous.summaryId || next.summaryText !== previous.summaryText)) {
    yield {type:'thinking',turnId:next.activeTurnId,itemId:next.summaryId,text:next.summaryId===previous.summaryId && next.summaryText.startsWith(previous.summaryText) ?
      next.summaryText.slice(previous.summaryText.length) : next.summaryText};
  }
  if (JSON.stringify(previous.queue) !== JSON.stringify(next.queue)) yield {type:'queue',items:next.queue};
  if (!next.busy && previous.busy) yield {type:'working',busy:false,turnActivity:next.turnActivity};
  else if (changedTurns && previous.busy===next.busy) yield {type:'codex-turns',turnActivity:next.turnActivity};
}

async function* follow(state, signal) {
  let queued = [],
    resync = false,
    disconnected = false,
    wake;
  const changed = (frame) => {
    if (frame.type === 'disconnected') disconnected = true;
    else if (!resync) {
      // A suspended phone can fall far behind. Its history cursor can fill any gap after a fresh snapshot.
      if (queued.length < 128) queued.push(frame);
      else {
        queued = [];
        resync = true;
      }
    }
    wake?.();
  };
  const aborted = () => wake?.();
  state.bus.on('frame', changed);
  signal.addEventListener('abort', aborted, { once: true });
  try {
    yield* snapshot(state);
    while (!signal.aborted) {
      if (disconnected) throw new Error('Codex 已断开');
      if (resync) {
        resync = false;
        yield* snapshot(state);
      } else if (queued.length) yield queued.shift();
      else {
        await new Promise((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    }
  } finally {
    state.bus.off('frame', changed);
    signal.removeEventListener('abort', aborted);
  }
}

export function codexHost({ rpc, root, workspaces, sandbox, approvals, codexHome, showDesktopHistory = false, sharedSocket, isArchived = () => false, notify = () => {}, subscribed = () => false }) {
  const path = join(root, 'codex-threads.json');
  const sendNotice=notify, noticeFile=join(root,'codex-completed-notices.json');
  const delivered=new Set(readStoredJson(noticeFile)?.tags || []);
  notify=event=>{
    if(event.tag?.startsWith('codex-') && !event.tag.startsWith('codex-question-') && ['会话有新回复','Codex 运行失败','Codex 会话有新回复'].includes(event.title)) {
      if(delivered.has(event.tag))return;
      delivered.add(event.tag);
      if(delivered.size>512)delivered.delete(delivered.values().next().value);
      saveStoredJson(noticeFile,{tags:[...delivered]});
    }
    sendNotice(event);
  };
  const index = new Map(Object.entries(readStoredJson(path) || {}));
  const sideFile=join(root,'codex-attached-parents.json');
  const parents=new Map(Object.entries(readStoredJson(sideFile) || {}));
  const desktop = showDesktopHistory && desktopHistory(rpc, () => new Map(
    [...index].filter(([,entry]) => entry.threadId).map(([id,entry]) => [entry.threadId,id])
  ),parents);
  const queue = queueActions(root);
  const tierFile = join(root,'codex-desktop-speed.json');
  const desktopTiers = new Map(Object.entries(readStoredJson(tierFile) || {}));
  const rememberTier = (thread, model, serviceTier) => {
    const previous = desktopTiers.get(thread);
    if (previous?.model === model && previous.serviceTier === serviceTier) return;
    desktopTiers.set(thread,{model,serviceTier});
    saveStoredJson(tierFile,Object.fromEntries(desktopTiers));
  };
  function observedSettings(thread, settings) {
    if (desktopTiers.has(thread) && settings?.model && Object.hasOwn(settings,'serviceTier'))
      rememberTier(thread,settings.model,settings.serviceTier);
  }
  const edits=conversationEdits(root,queue.drafts);
  let live;
  const input = desktop && desktopInput(rpc, desktop, root, notify, queue, (thread,work) => live?.withOwner(thread,work));
  const saved = () => saveStoredJson(path, Object.fromEntries(index));
  const local = (id) => {
    if (desktop && isDesktopChat(id)) throw new HttpError(409, '这项会话设置请在 Codex 桌面调整');
    const entry = index.get(id);
    if (!entry || (!workspaces.includes(entry.cwd) && !(desktop && entry.projectId)))
      throw new HttpError(404, '这个会话没有在此 Codex 网关登记');
    return entry;
  };
  const loaded = new Map(),
    byThread = new Map(),
    loads = new Map(),
    writes = new Map(),
    requests = new Map();
  const options = { sandbox, approvalPolicy: 'on-request' };
  const unavailable = () => new HttpError(409, '先前发送的结果还未确认，请核对历史后再操作');
  async function workspace(path = workspaces[0], projectId) {
    if (desktop) {
      const project = (await desktop.projects()).find(p =>
        (!projectId || projectId === path || projectId === p.id) && p.roots.some(r => r.path === path));
      if (project) return { id: project.id, path, projectId: project.id };
    }
    if (workspaces.includes(path)) return { id: path, path };
    throw new HttpError(403, '请选择在这台电脑登记的 Codex 工作区');
  }
  const progress = codexProgress(root,rpc);
  const commands = commandDetails(rpc);
  const plans = codexPlans({ root, reader: rpc, withOwner: async (session, native, work) => {
    if (isDesktopChat(session)) {
      if (input?.state(session)) return work(rpc);
      return live?.withOwner(native, work);
    }
    const state = await load(session);
    if (state.native === native && !state.turn) return work(rpc);
  } });
  const asyncPrompts = asyncQuestions({ root, withOwner: async (session, native, work) => {
    if (isDesktopChat(session)) {
      if (input?.state(session)?.turn) return work(rpc);
      if (live?.state(session)?.turn) return live.withOwner(native, work);
      return;
    }
    const state = await load(session);
    if (state.native === native && state.turn) return work(rpc);
  } });
  const questions = codexQuestions({notify, plans, asyncPrompts,
    changed: id => loaded.get(id)?.bus.emit('frame',{type:'questions-changed'}),
    resolve: async id => {
      if (desktop && isDesktopChat(id)) {
        const t = await desktop.get(id);
        if (!t.archived) await live?.watch(id);
        return {native:id.slice('session-codex-'.length), updatedAt:t.updatedAt, archived:t.archived};
      }
      const e = local(id);
      return {native:e.threadId, updatedAt:e.updatedAt, archived:isArchived(id)};
    },
  });
  if (desktop && sharedSocket) live = desktopLive(sharedSocket, questions, commands, {
    subscribed,
    progress, notify, approve:handleApproval, settings:observedSettings,
    resolved:key=>requests.get(key)?.abort.abort(), cancel:cancelRequests,
  });
  const background=desktop && desktopBackground({desktop,rpc,live,subscribed,notify});
  async function desktopPage(record, paging) {
    const tail = paging?.beforeSeq === undefined && paging?.throughSeq === undefined;
    if (tail && !record.archived) await live?.watch(record.id);
    const native = record.id.slice('session-codex-'.length);
    let result = await desktop.timeline(record, paging);
    if (!result) {
      const state = {native, rows:[], items:new Map(), turns:new Map(), delivered:new Set(), draft:''};
      for await (const turn of desktop.turns(record, 'full')) {
        recordTurnActivity(state.turns,turn);
        if (turn.status==='inProgress') state.turn=turn.id;
        for (const item of turn.items) appendItem(state, item, (turn.startedAt || 0) * 1000, turn.id);
      }
      result = page(state, paging);
    }
    const owner = input.state(record.id) || live?.state(record.id);
    if (tail && owner?.steps?.size) {
      let part = 0;
      for (const {item,turn} of owner.steps.values()) {
        const view = activityRow(item,false,native,turn);
        const stored = result.messages.find(row => row.callId === view.callId);
        if (stored) {
          if (stored.phase !== 'end' || view.phase === 'end') Object.assign(stored,view);
        } else if (result.cursor >= 0 && turn===owner.turn) {
          result.messages.push({seq:result.cursor,part:++part,at:item.startedAtMs || 0,turnId:turn,itemId:item.id,...view});
        }
      }
    }
    const activeTurnId = owner?.turn || live?.state(record.id)?.turn || result.activeTurnId || null;
    const busy = !!(activeTurnId || record.running || result.busy);
    // The timeline can identify the turn before the live writer finishes joining.
    // queue.change verifies the same turn again on the writer before delivering.
    const canGuide = !!activeTurnId || !busy;
    const queue = await input.queued(record.id, {turnId:activeTurnId, canGuide, readOnly:record.archived});
    return { ...result, busy,activeTurnId, modelSettings:owner?.modelSettings || desktopTiers.get(native),
      draft: owner?.draft || '', draftPhase:owner?.draftPhase, summaryText: owner?.summary?.text || '',
      summaryId:owner?.summary?.itemId, queue, readOnly: record.archived };
  }
  async function load(id) {
    const entry = local(id);
    if (loaded.has(id)) return loaded.get(id);
    if (loads.has(id)) return loads.get(id);
    const task = (async () => {
      const place = await workspace(entry.cwd, entry.projectId);
      if (entry.projectId && place.projectId !== entry.projectId) throw new HttpError(403, '这条会话的项目已移除');
      const params = { cwd: place.path, ...options, ...(!workspaces.includes(place.path) ? {sandbox:'read-only'} : {}) };
      let response;
      if (entry.threadId) {
        try {
          response = await rpc.call('thread/resume', { threadId: entry.threadId, ...params });
        } catch (e) {
          // A new, empty native thread might not have a rollout file yet.
          if (entry.sent || entry.pending?.length || !/not found|no rollout|not materializ/i.test(e.message))
            throw e;
        }
      }
      if (!response) response = await rpc.call('thread/start', { ...params, historyMode:'paginated', ...(place.projectId ? {projectId:place.projectId} : {}) });
      const thread = response.thread;
      const state = {
        id,
        native: thread.id,
        bus: new EventEmitter(),
        rows: [],
        turns: new Map(),
        items: new Map(),
        delivered: new Set(),
        draft: '',
        turn: null,
      };
      for (const turn of thread.turns || []) {
        recordTurnActivity(state.turns,turn);
        for (const item of turn.items) appendItem(state, item, (turn.startedAt || 0) * 1000, turn.id);
        if (turn.status === 'inProgress') state.turn = turn.id;
      }
      entry.threadId = thread.id;
      saved();
      loaded.set(id, state);
      byThread.set(thread.id, state);
      return state;
    })().finally(() => loads.delete(id));
    loads.set(id, task);
    return task;
  }

  function writing(id, work) {
    const prev = writes.get(id) || Promise.resolve();
    const task = prev.catch(() => {}).then(work);
    writes.set(id, task);
    return task.finally(() => { if (writes.get(id) === task) writes.delete(id); });
  }
  async function refreshQueue(state, advance = false) {
    const entry = local(state.id);
    const rows = await queue.rows(rpc,state.native);
    const archived = isArchived(state.id);
    const items = queue.view(rows,{threadId:state.native,turnId:state.turn,readOnly:archived});
    if (JSON.stringify(items) !== JSON.stringify(state.queue || [])) {
      state.queue = items;
      state.bus.emit('frame',{type:'queue',items});
    }
    let dirty = !!entry.queued !== !!rows.length;
    entry.queued = !!rows.length;
    for (const id of Object.keys(entry.queuedModels || {})) if (!rows.some(r=>r.clientUserMessageId === id)) {
      delete entry.queuedModels[id]; dirty = true;
    }
    if (dirty) saved();
    const first = rows[0];
    if (advance && first && !archived && !state.turn && !queue.held(state.native,first.id)) {
      const chosen = entry.queuedModels?.[first.clientUserMessageId];
      if (chosen) await rpc.call('thread/settings/update',{threadId:state.native,...nativeModelSettings(chosen)});
      const {turn} = await rpc.call('thread/queue/start',{threadId:state.native,queuedSubmissionId:first.id});
      if (state.finished !== turn.id) state.turn = turn.id;
    }
    return rows;
  }
  const refreshAfterTurn = id => void writing(id, async () => {
    if (!isArchived(id)) await refreshQueue(await load(id),true);
  }).catch(() => {});
  const queueRetry = setInterval(() => {
    for (const [id,entry] of index) if (entry.queued && !writes.has(id) && !loaded.get(id)?.turn)
      refreshAfterTurn(id);
  },3000);
  queueRetry.unref();

  function cancelRequests(threadId, turnId) {
    for (const [key, request] of requests)
      if (request.threadId === threadId && (!turnId || request.turnId === turnId)) {
        request.abort.abort();
        requests.delete(key);
      }
  }
  rpc.on('disconnect', () => {
    for (const state of loaded.values()) state.bus.emit('frame', { type: 'disconnected' });
    for (const request of requests.values()) request.abort.abort();
    requests.clear();
    loaded.clear();
    byThread.clear();
    questions.clear('local');
    commands.forget();
  });
  rpc.on('request', (method, p, answer, key) => {
    const state = byThread.get(p.threadId) || (input && input.state('session-codex-' + p.threadId));
    if(state && method==='mcpServer/elicitation/request') { questions.form(state.id,p,answer,key); return true; }
    if (state && method === 'item/tool/requestUserInput') {
      questions.hold(state.id, p, answer, key);
      return;
    }
    if (!handleApproval(state,method,p,answer,key,false)) {
      answer(null,{code:-32601,message:'This mobile gateway does not handle this request'});
    }
  });
  function handleApproval(state,method,p,answer,key,shared) {
    const native = state && nativeApproval(method,p);
    if (!native || !approvals) return false;
    if (requests.has(key)) return true;
    const abort=new AbortController();
    requests.set(key,{...p,abort});
    void approvals.hold({sessionId:state.id,callId:p.itemId,...native,signal:abort.signal},
      // A second desktop client can resolve the request even with the phone closed.
      () => shared ? new Promise(resolve=>abort.signal.addEventListener('abort',()=>resolve('cancelled'),{once:true})) : undefined
    ).then(outcome=>{
      if (!abort.signal.aborted && (!shared || ['allowed-once','allowed-session','rejected'].includes(outcome))) answer(native.response(outcome));
    }).catch(()=>{}).finally(()=>{if(requests.get(key)?.abort===abort)requests.delete(key);});
    return true;
  }
  rpc.on('notification', (method, p) => {
    if (method === 'serverRequest/resolved') {
      requests.get(p.requestId)?.abort.abort();
      questions.resolved(p.requestId);
      return;
    }
    const state = byThread.get(p.threadId);
    const owner = !state && input && input.state('session-codex-' + p.threadId);
    if (method === 'thread/settings/updated') {
      if (owner) observedSettings(p.threadId,p.threadSettings);
      if (state) state.bus.emit('frame',{type:'model-changed'});
    }
    if (state || owner) progress.observe(method,p);
    const observed = (owner || state) && observeCommand(commands, method, p);
    if (owner && observed) rememberCommand(owner,p.turnId,observed);
    const session = state?.id || (desktop && p.threadId && 'session-codex-' + p.threadId);
    if (session && method === 'turn/started') questions.start(session, p.turn.id);
    if (session && (['thread/closed','thread/archived','thread/deleted'].includes(method) ||
        (method === 'thread/status/changed' && ['idle','notLoaded','systemError'].includes(p.status?.type)))) {
      questions.end(session);
    }
    if (session && method === 'turn/completed') {
      questions.end(session, p.turn.id);
      if (!state) cancelRequests(p.threadId, p.turn.id);
    }
    if (!state) return;
    const frame = (value) => state.bus.emit('frame', value);
    if (method === 'thread/queue/changed') {
      refreshAfterTurn(state.id);
    } else if (method === 'turn/started') {
      state.turn = p.turn.id;
      state.summary = null;
      state.draft = '';
      state.draftPhase = null;
      const info = recordTurnActivity(state.turns,p.turn,'inProgress',Date.now());
      frame({ type: 'working', busy: true,activeTurnId:p.turn.id,turnActivity:[info] });
      if (local(state.id).queued) refreshAfterTurn(state.id);
    } else if (method === 'item/agentMessage/delta') {
      state.draft += p.delta;
      frame({ type:'delta', text:p.delta, ...(state.draftPhase ? {draftPhase:state.draftPhase} : {}), ...(p.turnId ? {turnId:p.turnId} : {}) });
    } else if (method === 'item/commandExecution/outputDelta' && observed) {
      // A command can generate many native chunks per second. Coalesce before
      // encrypting a phone frame; the detail view can always read the latest tail.
      if (!state.outputTimer) {
        state.outputTimer = setTimeout(() => {
          state.outputTimer = null;
          for (const [turnId,item] of state.pendingOutput?.values() || []) {
            if (item.status !== 'inProgress') continue;
            const row = state.items.get(JSON.stringify([turnId,item.id]));
            if (!row || row.phase === 'end') continue;
            Object.assign(row,activityRow(item,false,state.native,turnId));
            state.outputPart = (state.outputPart || 0) + 1;
            if (state.outputPart > 48) { frame({type:'snapshot',...page(state)}); state.outputPart = 0; }
            else frame({type:'message',...row,part:state.outputPart,replaceStep:true});
          }
          state.pendingOutput?.clear();
        },100);
        state.outputTimer.unref();
      }
      state.pendingOutput ??= new Map();
      state.pendingOutput.set(p.itemId,[p.turnId,observed]);
    } else if (method === 'item/reasoning/summaryTextDelta') {
      const text = summaryDelta(state, p);
      if (text) frame({type:'thinking',text,itemId:p.itemId,turnId:p.turnId});
    } else if (method === 'item/completed' || method === 'item/started') {
      const item = observed || p.item;
      if (item?.type==='agentMessage') state.draftPhase=method==='item/started' ? item.phase : null;
      if (method === 'item/completed' && item?.type === 'reasoning' && state.summary?.itemId === item.id) {
        const text = state.summary.text;
        state.summary = null;
        if (!activityRow(item) && text) {
          appendItem(state, {...item,summary:[text]}, Date.now(), p.turnId, true);
          return;
        }
      }
      appendItem(state, item, Date.now(), p.turnId, true, method === 'item/started');
    } else if (method === 'turn/completed') {
      const info = recordTurnActivity(state.turns,p.turn,p.turn.status,Date.now());
      for (const item of p.turn.items || []) appendItem(state, item, Date.now(), p.turn.id, true);
      state.summary = null;
      state.finished = p.turn.id;
      state.turn = null;
      state.draft = '';
      cancelRequests(p.threadId, p.turn.id);
      const failed = p.turn.status === 'failed';
      frame({
        type: 'working',
        busy: false,
        turnActivity:[info],
        ...(failed ? { error: p.turn.error?.message || 'Codex 未完成本轮回复' } : {}),
      });
      const entry = local(state.id);
      if (entry.queued) refreshAfterTurn(state.id);
      entry.updatedAt = Date.now();
      saved();
      if (p.turn.status === 'completed' || failed) {
        const last = state.rows.at(-1);
        const summary = last?.role === 'assistant' ? last.text.slice(0, 120) : 'Codex 已完成回复';
        notify({
          sessionId: state.id,
          tag: 'codex-' + p.turn.id,
          title: failed ? 'Codex 运行失败' : '会话有新回复',
          body: failed ? '打开会话查看本轮结果' : summary,
        });
      }
    }
  });

  async function catalog() {
    const rows = [];
    let cursor;
    do {
      const result = await rpc.call('model/list', { limit: 100, ...(cursor ? { cursor } : {}) });
      rows.push(...result.data.filter((m) => !m.hidden));
      cursor = result.nextCursor;
    } while (cursor);
    const supported = rows.map(model=>({...model,serviceTiers:speedTiers(model)}));
    if (!supported.some(model=>model.serviceTiers.length)) return supported;
    const flags = new Map();
    try {
      for await (const feature of pages(rpc,'experimentalFeature/list',{limit:100})) {
        if (feature.name === 'fast_mode' || feature.name === 'ultrafast_mode') flags.set(feature.name,feature.enabled);
      }
    } catch (error) {
      if (error.rpcCode === -32601) return supported;
      return supported.map(model=>({...model,serviceTiers:[]}));
    }
    for (const model of supported) model.serviceTiers = model.serviceTiers.filter(t =>
      t.id === 'ultrafast' ? (flags.get('ultrafast_mode') ?? flags.get('fast_mode')) !== false :
      t.id !== 'priority' || flags.get('fast_mode') !== false);
    return supported;
  }
  async function selection(input) {
    const models = await catalog();
    const found = models.find((m) => (m.model || m.id) === input?.model);
    if (input?.provider !== 'codex' || !found) throw new HttpError(400, 'Codex 没有提供这个模型');
    const hasTier = Object.hasOwn(input,'serviceTier');
    if (hasTier && input.serviceTier !== null && input.serviceTier !== 'default' &&
        !found.serviceTiers.some(t => t.id === input.serviceTier))
      throw new HttpError(400,'此 Codex 模型未提供这个速度档位');
    if (
      input.reasoningEffort &&
      !found.supportedReasoningEfforts?.some((e) => e.reasoningEffort === input.reasoningEffort)
    )
      throw new HttpError(400, '此模型不支持这个推理等级');
    return {
      provider: 'codex',
      model: input.model,
      ...(hasTier ? {serviceTier:input.serviceTier} : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    };
  }

  async function address(id) {
    if (desktop && isDesktopChat(id)) {
      const record = await desktop.get(id);
      return {...record, threadId:id.slice('session-codex-'.length)};
    }
    const entry = local(id);
    return {...entry, archived:isArchived(id)};
  }
  async function withWriter(id,work) {
    const record = await address(id);
    if (record.archived) throw new HttpError(409,'请先取消归档');
    if (desktop && isDesktopChat(id)) {
      const apply = client => work(client,record.threadId);
      const shared = await live?.withOwner(record.threadId,async client=>{
        await resumeDesktop(client,record.threadId);
        return {value:await apply(client)};
      });
      if (shared) return shared.value;
      return input.withWriter(id,apply);
    }
    return writing(id,async()=>work(rpc,(await load(id)).native));
  }
  function aliasFor(native,record,side=false) {
    if(desktop && (side || record.desktop)) {
      const id='session-codex-'+native;
      if(side) {parents.set(id,record.threadId);saveStoredJson(sideFile,Object.fromEntries(parents));}
      return id;
    }
    for(const [id,e] of index) if(e.threadId===native) return id;
    const id='session-'+randomUUID();
    index.set(id,{threadId:native,cwd:record.cwd,projectId:record.projectId,sent:true,updatedAt:Date.now(),...(side?{side:true}:{})});
    saved();return id;
  }
  function branchWriter(id,record,work) {
    return writing(id,async()=>{
      const shared=record.desktop && await live?.withOwner(record.threadId,async client=>({value:await work(client,record.threadId)}));
      return shared?shared.value:work(rpc,record.threadId);
    });
  }
  async function fileScope(requested,id) {
    if (id) {
      const record = await address(id);
      if (requested && requested !== record.cwd) return workspace(requested);
      return {path:record.cwd};
    }
    return workspace(requested);
  }
  const projects = desktop && projectActionsFor(rpc,()=>desktop.projects());
  const supported = new Set(actions);
  if (!projects) for(const action of projectActions) supported.delete(action);
  if (sandbox === 'read-only') for (const name of [...supported]) if (name.startsWith('upload/')) supported.delete(name);
  const host = {
    engine: 'codex',
    busy: () => writes.size > 0 || requests.size > 0 || loads.size > 0 || !!input?.busy() || !!live?.busy() ||
      [...loaded.values()].some(s => s.turn),
    capabilities:{nativeQueue:true,queueDrafts:true,quotedQuestionReplies:true,codexActions:[...supported]},
    questions,
    async observeApprovals(id) {
      if (desktop && isDesktopChat(id) && !(await desktop.get(id)).archived) await live?.watch(id);
    },
    close() {
      for (const {abort} of requests.values()) abort.abort();
      background?.close?.();progress.close();
      clearInterval(queueRetry);
      for (const s of loaded.values()) clearTimeout(s.outputTimer);
      input && input.close(); live?.close(); questions.clear();
    },
    async step(id, callId) {
      if (desktop && isDesktopChat(id)) {
        await desktop.get(id);
        return commands.read(id.slice('session-codex-'.length),callId);
      }
      return commands.read(local(id).threadId,callId);
    },
    actions:supported,
    fileScope,
    async noteRead(id) {
      const record=await address(id);
      if(record.threadId) await markNativeRead(rpc,record.threadId,true,record.archived);
    },
    async manage(action,data) {
      if (projectActions.includes(action) && projects) return projects(action,data);
      if (action === 'references/search') return projectReferences(data,await fileScope(data.workspace,data.session));
      if(action==='codex/skills' && data.draft===true) return sessionAction(action,data,{rpc,cwd:(await workspace(data.workspace)).path});
      const record=await address(data.session);
      if (!record.threadId) throw new HttpError(409,'请先在会话发一条消息');
      if(action==='codex/history-draft' || action==='codex/history-edit') {
        if(record.archived) throw new HttpError(409,'已归档会话仅供查看');
        if(action==='codex/history-draft') return branchWriter(data.session,record,(client,threadId)=>edits.preview(client,threadId,data));
        const writer=data.kind==='fork' ? work=>branchWriter(data.session,record,work) : work=>withWriter(data.session,work);
        const result=await writer((client,threadId)=>edits.edit(client,threadId,record.cwd,data,()=>{
          const old=loaded.get(data.session);
          if(old) {old.bus.emit('frame',{type:'disconnected'});loaded.delete(data.session);byThread.delete(threadId);}
        }));
        const {threadId,...draft}=result;
        return {...draft,session:threadId===record.threadId?data.session:aliasFor(threadId,record)};
      }
      if(action==='codex/side-open' || action==='codex/side-transfer') {
        if(record.archived) throw new HttpError(409,'已归档会话仅供查看');
        let native;
        if(action==='codex/side-transfer') {
          if(typeof data.itemId!=='string' || !/^[\w-]{43}$/.test(data.revision || '')) throw new HttpError(400,'队列条目无效');
          native=(await branchWriter(data.session,record,client=>edits.transfer(client,record.threadId,data.itemId,data.revision))).threadId;
        } else {
          for await(const t of pages(rpc,'thread/list',{attachedToThreadId:record.threadId,currentAccountOnly:true,limit:100}))
            if(t.id===data.child && t.attachedToThreadId===record.threadId) {native=t.id;break;}
          if(!native) throw new HttpError(404,'这条侧边聊天不属于当前会话');
          const pending=edits.pending(record.threadId,native);
          if(pending && data.resume===true) await branchWriter(data.session,record,client=>edits.transfer(client,record.threadId,pending.id,pending.revision));
          else if(pending) return {pending:true,text:pending.row?.input.filter(p=>p.type==='text').map(p=>p.text).join('\n').slice(0,4000),uncertain:pending.stage==='removing',session:aliasFor(native,record,true)};
        }
        return {session:aliasFor(native,record,true)};
      }
      return sessionAction(action,data,{rpc,threadId:record.threadId,progress,cwd:record.cwd,archived:record.archived,readOwner:async work=>{
          const shared=record.desktop && await live?.withOwner(record.threadId,async client=>({value:await work(client)}));
          return shared?shared.value:work(rpc);
        },owner:work=>withWriter(data.session,work),
        readImage:(client,threadId,data) => readCodexImage(client,threadId,data,record.cwd,codexHome)});
    },
    async search(searchTerm,cursor,archived=false) {
      const ids=new Map([...index].map(([id,e])=>[e.threadId,id]));
      const page=await rpc.call('thread/search',{searchTerm,cursor,archived,currentAccountOnly:true,
        sourceKinds:['cli','vscode','appServer'],limit:40});
      const items=page.data.flatMap(({thread,snippet})=>{
        const sessionId=ids.get(thread.id) || (desktop && !thread.parentThreadId && !thread.attachedToThreadId && !thread.ephemeral && 'session-codex-'+thread.id);
        return sessionId ? [{sessionId,snippet}] : [];
      });
      return {items,hasMore:!!page.nextCursor,after:page.nextCursor};
    },
    async fork(id,atSeq,turnId) {
      const record=await address(id);
      if (!record.threadId) throw new HttpError(409,'空会话还没有可分支的轮次');
      if (atSeq!==undefined && !turnId) {
        const result=await host.history(id,{limit:1,beforeSeq:atSeq+1,throughSeq:atSeq+1});
        turnId=result.messages.find(m=>m.seq===atSeq)?.turnId;
        if (!turnId) throw new HttpError(409,'该条回复的轮次已改变');
      }
      const {thread}=await rpc.call('thread/fork',{threadId:record.threadId,...(turnId ? {lastTurnId:turnId} : {})});
      if (desktop && isDesktopChat(id)) return 'session-codex-'+thread.id;
      const alias='session-'+randomUUID();
      index.set(alias,{cwd:record.cwd,projectId:record.projectId,threadId:thread.id,sent:true,updatedAt:Date.now()});
      saved();
      return alias;
    },
    slashCommands: false,
    resolveWorkspace: workspace,
    async workspaces() {
      const items = workspaces.map((path, i) => ({
        id: path,
        path,
        name: basename(path) || path,
        default: i === 0,
        sessionIds: [...index].filter(([, v]) => v.cwd === path).map(([id]) => id),
      }));
      if (desktop) {
        const ownedMeta = new Map();
        const [projects, sessions, membership] = await Promise.all([
          desktop.projects(), desktop.list(ownedMeta), desktopMembership(codexHome),
        ]);
        const groups = new Map(projects.map(p => [p.id, {id:p.id, name:p.name, path:p.roots[0].path, roots:p.roots.map(r=>r.path), nativeProject:true, sessionIds:[]}]));
        const recent = {id:'codex-recent', name:'最近', recent:true, readOnly:true, sessionIds:[]};
        for (const s of sessions) {
          const p = await projectFor(s, projects, membership);
          groups.get(p?.id)?.sessionIds.push(s.id);
          recent.sessionIds.push(s.id);
        }
        const assignedMobile = new Set();
        for (const [id,e] of index) {
          if (e.side) continue;
          const native = ownedMeta.get(id);
          if (native) recent.sessionIds.push(id);
          const record = native?.projectId === undefined ? e : {...e, projectId:native.projectId};
          const p = await projectFor(record, projects, native ? membership : undefined);
          if (p) {
            groups.get(p.id).sessionIds.push(id);
            assignedMobile.add(id);
          }
        }
        for (let i = items.length - 1; i >= 0; i--) {
          const group = [...groups.values()].find(w => w.path === items[i].path);
          if (group) { group.default = items[i].default; items.splice(i,1); }
          else items[i].sessionIds = items[i].sessionIds.filter(id => !assignedMobile.has(id));
        }
        items.unshift(...groups.values());
        if (recent.sessionIds.length) items.push(recent);
      }
      return { defaultId: items.find(item => item.default)?.id || workspaces[0], roots: [...new Set(items.map(i=>i.path).filter(Boolean))], items };
    },
    workspaceFlags: () => ({ archived: new Set(), pinned: new Set() }),
    async create(cwd, workspaceId, alias = 'session-' + randomUUID()) {
      const place = await workspace(cwd, workspaceId);
      if (index.has(alias) && local(alias).cwd !== cwd) throw new HttpError(409, '这个会话已绑定其他工作区');
      if (!index.has(alias)) {
        index.set(alias, { cwd, updatedAt: Date.now(), ...(place.projectId ? {projectId:place.projectId} : {}) });
        saved();
      }
      return alias;
    },
    async list() {
      const registered = desktop && [...index.values()].some(e => e.projectId)
        ? new Set((await desktop.projects()).map(p => p.id)) : new Set();
      const mobile = [...index]
        .filter(([, e]) => !e.side && (workspaces.includes(e.cwd) || registered.has(e.projectId)))
        .map(([id, e]) => ({
          id,
          cwd: e.cwd,
          blank: !e.sent,
          updatedAt: e.updatedAt,
          running: !!loaded.get(id)?.turn,
        }));
      const meta=new Map();
      if(desktop) {
        const others=await desktop.list(meta);
        return mobile.map(m=>({...m,...meta.get(m.id)})).concat(others);
      }
      const ids=mobile.map(m=>index.get(m.id).threadId).filter(Boolean);
      for(let i=0;i<ids.length;i+=100) {
        const result=await rpc.call('thread/list',{includedThreadIds:ids.slice(i,i+100),currentAccountOnly:true,limit:100});
        for(const t of result.data) if(ids.includes(t.id)) meta.set(t.id,{...(result.readStates?.[t.id]?{nativeUnread:!!result.readStates[t.id].firstUnread}:{}),...(t.section?{section:t.section,pinned:t.section.name==='Pinned'}:{})});
      }
      return mobile.map(m=>({...m,...meta.get(index.get(m.id).threadId)}));
    },
    async models(id, cwd) {
      const record = id ? await address(id) : null;
      const directory = record?.cwd || (await workspace(cwd)).path;
      const [rows, settings, policy] = await Promise.all([
        catalog(), rpc.call('config/read',{includeLayers:false,cwd:directory}).catch(() => null),
        rpc.call('configRequirements/read',{}).catch(() => null),
      ]);
      const fallback = defaultModelSettings(rows,settings?.config || {},policy?.requirements?.models?.newThread || {});
      let current = fallback;
      if (id && desktop && isDesktopChat(id)) {
        const thread = record;
        const observed = live?.state(id)?.modelSettings || input.state(id)?.modelSettings;
        const saved = desktopTiers.get(id.slice('session-codex-'.length));
        const model = observed?.model || thread.model || saved?.model;
        const tier = observed || saved;
        if (model) current = {provider:'codex',model,reasoningEffort:observed?.effort || thread.effort,
          ...(tier?.model === model && Object.hasOwn(tier,'serviceTier') ? {serviceTier:tier.serviceTier} : {})};
      } else if (id) current = local(id).selection || fallback;
      return {
        groups: [
          {
            id: 'codex',
            name: 'Codex',
            models: rows.map((m) => ({
              id: m.model || m.id,
              name: m.displayName,
              serviceTiers: m.serviceTiers,
              defaultServiceTier:m.serviceTiers.some(t => t.id === m.defaultServiceTier) ? m.defaultServiceTier : 'default',
              reasoning: {
                defaultEffort: m.defaultReasoningEffort,
                efforts: (m.supportedReasoningEfforts || []).map((e) => ({ id: e.reasoningEffort })),
              },
            })),
          },
        ],
        default: fallback,
        current,
      };
    },
    async selectModel(id, input) {
      const value = await selection(input);
      if (desktop && isDesktopChat(id)) {
        await withWriter(id, async (client,threadId)=>{
          await client.call('thread/settings/update',{threadId,...nativeModelSettings(value)});
          if (Object.hasOwn(value,'serviceTier')) rememberTier(threadId,value.model,value.serviceTier);
        });
        return value;
      }
      const previous = local(id).selection;
      if (previous?.model === value.model && Object.hasOwn(previous,'serviceTier') && !Object.hasOwn(value,'serviceTier'))
        value.serviceTier = previous.serviceTier;
      local(id).selection = value;
      saved();
      return value;
    },
    async rename(id,title) {
      const {threadId}=await address(id);
      if (threadId) await rpc.call('thread/name/set',{threadId,name:title});
    },
    async archive(id,archived) {
      const {threadId}=await address(id);
      if (!threadId) return;
      if (archived && isDesktopChat(id)) {
        const handled = await live?.withOwner(threadId, async client => {
          if (await desktopTurn(client,threadId)) throw new HttpError(409,'请先结束正在运行的轮次');
          await client.call('thread/archive',{threadId});
          return true;
        });
        if (handled) return;
      }
      if (archived && (loaded.get(id)?.turn || input?.state(id)?.turn))
        throw new HttpError(409,'请先结束正在运行的轮次');
      await rpc.call(archived?'thread/archive':'thread/unarchive',{threadId});
    },
    async pin(id,pinned) {
      const {threadId}=await address(id);
      if (!threadId) return;
      let section;
      if (pinned) {
        for await (const item of pages(rpc,'threadSection/list',{limit:100})) if(item.name==='Pinned') {section=item;break;}
        section ??= (await rpc.call('threadSection/create',{name:'Pinned'})).section;
      }
      await rpc.call('thread/section/move',{threadId,sectionId:section?.id || null});
    },
    async history(id, paging) {
      if (desktop && isDesktopChat(id)) {
        return desktopPage(await desktop.get(id), paging);
      }
      const state = await load(id);
      if (local(id).queued) await writing(id,() => refreshQueue(state));
      return page(state,paging);
    },
    async *events(id, signal) {
      if (desktop && isDesktopChat(id)) {
        let previous, lastQuestions = '';
        const revisions = {part:16};
        while (!signal.aborted) {
          const t = await desktop.get(id);
          const next = await desktopPage(t);
          if (signal.aborted) return;
          yield* desktopChanges(previous, next, revisions);
          const activeQuestions = questions.ids(id);
          if (activeQuestions !== lastQuestions) yield {type:'questions-changed'};
          lastQuestions = activeQuestions;
          previous = next;
          try { await delay((input.state(id)?.turn || live?.state(id)?.joined) ? 180 : 1000, undefined, { signal }); }
          catch (error) { if (signal.aborted) return; throw error; }
        }
        return;
      }
      const state = await load(id);
      if (local(id).queued) await writing(id,() => refreshQueue(state));
      if (!signal.aborted) yield* follow(state, signal);
    },
    async delivery(id, messageId) {
      if (desktop && isDesktopChat(id)) return input.delivery(id, messageId);
      const entry = local(id);
      if (entry.lastAccepted === messageId) return true;
      if (!entry.threadId) return false;
      const state = await load(id);
      if (state.delivered.has(messageId) || (entry.queued && (await queue.rows(rpc,state.native)).some(r=>r.clientUserMessageId===messageId))) {
        if (entry.pending?.includes(messageId)) {
          entry.pending = entry.pending.filter((value) => value !== messageId);
          entry.sent = true;
          saved();
        }
        return true;
      }
      if (entry.pending?.includes(messageId)) throw unavailable();
      return false;
    },
    async queue(id, itemId, action) {
      if (action.kind === 'discardDraft') {
        const {threadId} = await address(id);
        if (threadId) queue.drafts.discard(threadId,action.device,action.draftId);
        return {ok:true};
      }
      if (desktop && isDesktopChat(id)) return input.change(id,itemId,action);
      return writing(id,async () => {
        const state = await load(id);
        if (isArchived(id)) throw new HttpError(409,'已归档会话的队列仅供查看');
        const result = await queue.change(rpc,state.native,itemId,action,() => state.turn,local(id).cwd);
        if (result.started && state.finished !== result.turnId) state.turn = result.turnId;
        await refreshQueue(state);
        return result;
      });
    },
    releaseQueueDraft(id,draft) {
      const thread = desktop && isDesktopChat(id) ? id.slice('session-codex-'.length) : index.get(id)?.threadId;
      if (thread) queue.drafts.discard(thread,draft.device,draft.id);
    },
    async send(id, text, messageId, images, model, mode, draft, skills, expectedTurn) {
      if (desktop && isDesktopChat(id)) {
        const chosen = model && mode !== 'steer' ? await selection(model) : undefined;
        return input.send(id, text, messageId, mode, images, draft,skills,expectedTurn,chosen,desktopTiers.get(id.slice('session-codex-'.length)));
      }
      return writing(id, async () => {
          const state = await load(id),
            entry = local(id);
          if (entry.lastAccepted === messageId || state.delivered.has(messageId)) return;
          if (entry.pending?.includes(messageId)) throw unavailable();
          if (isArchived(id)) throw new HttpError(409,'已归档会话仅供查看');
          if (mode === 'steer' && (!state.turn || (expectedTurn && expectedTurn!==state.turn))) throw new HttpError(409, '原来的 Codex 轮次已结束');
          const previousSelection = entry.selection;
          const chosen = model ? await selection(model) : previousSelection;
          const skillParts=await selectedSkills(rpc,entry.cwd,skills);
          const params = {
            threadId: state.native,
            clientUserMessageId: messageId,
            ...(draft ? queue.drafts.submission(state.native,draft,text,[...nativeMessage('',images),...skillParts]) : {input:[...nativeMessage(text,images),...skillParts]}),
          };
          entry.pending = [...(entry.pending || []), messageId];
          saved();
          try {
            if (mode === 'steer') await rpc.call('turn/steer', { ...params, expectedTurnId: state.turn });
            else if (state.turn || entry.queued) {
              entry.queued = true;
              if (chosen) (entry.queuedModels ??= {})[messageId] = chosen;
              saved();
              await rpc.call('thread/queue/add',params);
            } else {
              const { turn } = await rpc.call('turn/start', {
                ...params,
                ...nativeModelSettings(chosen),
              });
              if (state.finished !== turn.id) state.turn = turn.id;
            }
          } catch (e) {
            if (e.rpcCode !== undefined) {
              entry.pending = entry.pending.filter((v) => v !== messageId);
              saved();
            }
            throw e;
          }
          entry.sent = true;
          entry.lastAccepted = messageId;
          entry.updatedAt = Date.now();
          if (mode !== 'steer' && model && entry.selection === previousSelection) entry.selection = chosen;
          entry.pending = entry.pending.filter((v) => v !== messageId);
          saved();
          if (entry.queued) await refreshQueue(state,true).catch(() => {});
        });
    },
    async stop(id) {
      if (desktop && isDesktopChat(id)) {
        return withWriter(id,async(client,threadId)=>{
          const turnId=await desktopTurn(client,threadId);
          if(turnId) await client.call('turn/interrupt',{threadId,turnId});
        });
      }
      const state = await load(id);
      const turnId = state.turn;
      if (!turnId) return;
      const done = Promise.withResolvers();
      const changed = (frame) => {
        if (frame.type === 'disconnected') done.reject(new Error('Codex 已断开'));
        else if (state.finished === turnId) done.resolve();
      };
      state.bus.on('frame', changed);
      const timer = setTimeout(() => done.reject(new Error('Codex 尚未确认停止')), 30000);
      try {
        await Promise.all([done.promise, rpc.call('turn/interrupt', { threadId: state.native, turnId })]);
      } finally {
        clearTimeout(timer);
        state.bus.off('frame', changed);
      }
    },
  };
  return host;
}
