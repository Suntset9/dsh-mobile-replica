import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CodexRpc } from './rpc.js';
import { summaryDelta } from './activity.js';
import { desktopTurn, resumeDesktop } from './queue.js';
import { pages } from './desktop-history.js';
import { reportedModelSettings } from './model-settings.js';

export const controlSocket = home => join(home, 'app-server-control', 'app-server-control.sock');
export async function isLoaded(client, threadId) {
  for await (const id of pages(client,'thread/loaded/list',{limit:100})) if (id === threadId) return true;
  return false;
}

// A second native client joins only a desktop turn that is already running.
// Native resume replays unanswered requests, even when the phone joins late.
export function desktopLive(path, questions, commands, hooks={}) {
  const rpc = new CodexRpc(null, null, null, path);
  const watching = new Map();
  const sharedKey = key => 'desktop/' + key;
  let retryAt = 0, closed = false;
  async function accessible() {
    if(typeof path==='object')return !closed;
    const socket=await stat(path).catch(()=>null);
    return !closed && socket?.isSocket() && socket.uid===process.getuid();
  }
  function release(thread, state) {
    if (watching.get(thread) !== state) return;
    watching.delete(thread);
    questions.end(state.id, undefined, 'desktop');
    hooks.cancel?.(thread);
    commands.forget(thread);
    if (state.joined || state.joining) void rpc.call('thread/unsubscribe',{threadId:thread}).catch(() => {});
  }
  const timer = setInterval(() => {
    for (const [thread,state] of watching) if (Date.now() - state.seen > 30000) release(thread,state);
  }, 10000);
  timer.unref();
  rpc.on('disconnect', () => {
    retryAt = Date.now() + 2000;
    for (const [thread,state] of watching) { questions.end(state.id,undefined,'desktop'); commands.forget(thread);hooks.cancel?.(thread); }
    watching.clear();
  });
  rpc.on('request', (method,p,answer,key) => {
    const state = watching.get(p.threadId);
    if((state?.joined || state?.joining) && method==='mcpServer/elicitation/request') questions.form(state.id,p,answer,sharedKey(key),'desktop');
    else if ((state?.joined || state?.joining) && method === 'item/tool/requestUserInput')
      questions.hold(state.id,p,answer,sharedKey(key),'desktop');
    else if(state?.joined || state?.joining)hooks.approve?.(state,method,p,answer,sharedKey(key),true);
  });
  rpc.on('notification',(method,p) => {
    if (method === 'serverRequest/resolved') { questions.resolved(sharedKey(p.requestId));hooks.resolved?.(sharedKey(p.requestId)); return; }
    const state = watching.get(p.threadId);
    if (!state) return;
    if (method === 'thread/status/changed' && p.status?.type === 'active' && !state.joined && !state.joining) {
      state.nextCheck = 0;
      void watch(state.id);
      return;
    }
    if (method === 'thread/settings/updated') {
      state.modelSettings = reportedModelSettings(p.threadSettings);
      hooks.settings?.(p.threadId,state.modelSettings);
      return;
    }
    if (!state.joining && !state.joined) return;
    hooks.progress?.observe(method,p);
    if (method === 'turn/started') {
      questions.start(state.id,p.turn.id,'desktop');
      state.draft = ''; state.draftPhase = null; state.summary = null; state.turn = p.turn.id;
    } else if (method === 'item/started' && p.item.type === 'agentMessage') state.draftPhase=p.item.phase;
    else if (method === 'item/agentMessage/delta') state.draft += p.delta;
    else if (method === 'item/reasoning/summaryTextDelta') summaryDelta(state,p);
    else if (method === 'item/completed' && p.item.type === 'agentMessage') {state.draft = ''; state.draftPhase=null;}
    else if (method === 'item/completed' && state.summary?.itemId === p.item.id) state.summary = null;
    else if (method === 'item/started' || method === 'item/completed' || method === 'item/commandExecution/outputDelta') {
      const item = observeCommand(commands,method,p);
      if (item) rememberCommand(state,p.turnId,item);
    } else if (method === 'turn/completed' || ['thread/closed','thread/archived','thread/deleted'].includes(method) ||
        (method === 'thread/status/changed' && ['notLoaded','systemError'].includes(p.status?.type))) {
      if(method==='turn/completed' && ['completed','failed'].includes(p.turn.status)) {
        hooks.notify?.({sessionId:state.id,tag:'codex-'+p.turn.id,title:p.turn.status==='failed'?'Codex 运行失败':'会话有新回复',body:'打开原会话查看本轮结果'});
      }
      release(p.threadId,state);
    }
  });
  async function watch(id, knownLoaded=false) {
    if (closed || Date.now() < retryAt) return;
    const thread = id.slice('session-codex-'.length);
    let state = watching.get(thread);
    if (!state) {
      if (watching.size >= 16) {
        const [old,s] = [...watching].sort((a,b) => a[1].seen - b[1].seen)[0];
        release(old,s);
      }
      state = {id, steps:new Map(), draft:'', seen:Date.now(), nextCheck:0};
      watching.set(thread,state);
    }
    state.seen = Date.now();
    if (state.pending) return state.pending;
    if (state.joined || state.nextCheck > Date.now()) return state;
    const current = () => !closed && watching.get(thread) === state;
    state.pending = (async () => {
      if (!await accessible()) { retryAt = Date.now()+2500; return; }
      const available = knownLoaded || await isLoaded(rpc, thread);
      if (!current()) return;
      state.available = available;
      if (!state.available) return;
      const {thread:record} = await rpc.call('thread/read',{threadId:thread,includeTurns:false});
      // Push polling also sees idle threads cached by the native server.
      // Resuming those would keep their writer alive after the desktop leaves.
      if (!current() || record?.status?.type !== 'active') return;
      state.joining = true;
      const joined = await resumeDesktop(rpc,thread,settings => {
        if (current()) {
          state.modelSettings = reportedModelSettings(settings);
          hooks.settings?.(thread,state.modelSettings);
        }
      });
      if (!current()) return;
      if (joined.status.type !== 'active') {
        release(thread,state);
        return;
      }
      state.joined = true;
      const turn = await desktopTurn(rpc,thread,joined);
      if (current()) state.turn = turn;
    })().catch(() => { /* Desktop may finish or disconnect between read and resume. */ })
      .finally(() => { state.joining = false; state.pending = null; state.nextCheck = Date.now()+1200; });
    await state.pending;
    return current() ? state : undefined;
  }
  async function withOwner(thread, work) {
    if (!await accessible())return;
    // Only join an existing desktop writer. Opening a saved transcript in a
    // fresh writer would turn an old plan back into an actionable decision.
    const client = new CodexRpc(null,null,null,path);
    try {
      if (await isLoaded(client,thread)) return await work(client);
    } finally { client.close(); }
  }
  async function watchLoaded(threads) {
    if(!threads.length || closed || Date.now()<retryAt || !await accessible())return;
    const visible=new Set(threads.map(t=>t.id));
    let joined=0;
    for await(const id of pages(rpc,'thread/loaded/list',{limit:100})) {
      if(!visible.has(id) || ++joined>16)continue;
      await watch('session-codex-'+id,true);
    }
  }
  return {watch, watchLoaded, withOwner, busy:() => [...watching.values()].some(s => s.turn || s.joining), state:id => watching.get(id.slice('session-codex-'.length)),
    close() { closed = true; clearInterval(timer); rpc.close(); watching.clear(); }};
}

export function observeCommand(commands, method, p) {
  if (method === 'item/commandExecution/outputDelta') return commands.delta(p.threadId,p.turnId,p.itemId,p.delta);
  if (p.item?.type === 'commandExecution' && (method === 'item/started' || method === 'item/completed'))
    return commands.update(p.threadId,p.turnId,p.item);
}

export function rememberCommand(state, turn, item) {
  state.steps ??= new Map();
  state.steps.set(item.id,{turn,item});
  if (state.steps.size > 16) state.steps.delete(state.steps.keys().next().value);
}
