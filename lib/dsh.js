import { hostService } from './host-service.js';
import { validateInitialModes, setSessionPermission } from './session-modes.js';
import { HttpError } from './store.js';
import { requirePermissionRuntime } from './permission-runtime.js';
// DSH 0.2.x session gateway. See upstream lib/mobile/host-bridge/endpoints.js and
// event-synthesis.js. Only text intended for the user crosses the mobile boundary.
function contentText(message) {
  return (message?.content || []).filter(p => p.type === 'text').map(p => p.text).join('');
}
// 手机端也要看到「做了什么」：把思考块与工具调用从同一条消息里拆出来。
// 体积控制在短摘要级别（参数 240 字、结果 400 字），详情留在 Mac 上看。
const ARGS_MAX = 240;
const OUTPUT_MAX = 400;
const clip = (text, max) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? value.slice(0, max) + '…' : value;
};
function reasoningText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(part => (typeof part === 'string' ? part : part?.text || '')).join('');
  return value && typeof value.text === 'string' ? value.text : '';
}
function reasoningOf(message) {
  // 块类型见过 reasoning，也准备 thinking（上游 reasoningText 两种都收）。
  return (message?.content || [])
    .filter(part => part && (part.type === 'reasoning' || part.type === 'thinking'))
    .map(part => reasoningText(part.text)).join('\n').trim();
}
// 图片块：宿主快照里是 {type:'image', attachmentId, mediaType, width, height}（见上游
// history-derive 的 attachments 展开）。手机按 attachmentId 直读附件库取字节。
function imagesOf(message, seq, sender) {
  // 会话日志里的图片块有两种形状：老的扁平 {attachmentId}，新的嵌套 {attachment:{...}}。
  // 之前只认扁平那种，桌面会话里的图片一张都读不出来（手机上就是「看不见图」）。
  return (message?.content || [])
    .filter(part => part && part.type === 'image')
    .map(part => {
      const ref = part.attachment || part;
      const attachmentId = ref.attachmentId || ref.id;
      if (typeof attachmentId !== 'string') return null;
      return { role: 'image', seq, sender, attachmentId,
        mediaType: ref.mediaType || part.mediaType || 'image/png',
        width: Number(ref.width ?? part.width) || 0,
        height: Number(ref.height ?? part.height) || 0 };
    })
    .filter(Boolean);
}
function toolCallsOf(message, seq) {
  const rows = [];
  for (const block of message?.content || []) {
    if (block?.type !== 'tool-call' || !block.name) continue;
    const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '');
    rows.push({ role: 'tool', phase: 'start', seq,
      callId: block.id != null ? String(block.id) : (typeof block.callId === 'string' ? block.callId : undefined),
      name: String(block.name), brief: clip(args, ARGS_MAX) });
    if (rows.at(-1).callId) callNames.set(rows.at(-1).callId, String(block.name));
  }
  return rows;
}
// 结果行常常不带工具名（宿主只在 source.name 里给一部分），靠 callId 回填。
const callNames = new Map();
export function eventView(event) {
  const d = event?.data;
  if (!d) return null;
  if (event.type === 'user/message' && d.source?.kind === 'user') {
    return { type: 'message', items: [
      { role: 'user', seq: event.seq, text: contentText(d) },
      ...imagesOf(d, event.seq, 'user'),
    ].filter(item => item.role !== 'user' || item.text) };
  }
  if (event.type === 'assistant/message') {
    const items = [];
    const thinking = reasoningOf(d.message);
    if (thinking) items.push({ role: 'thinking', seq: event.seq, text: clip(thinking, 1200) });
    const text = contentText(d.message);
    if (text) items.push({ role: 'assistant', seq: event.seq, text });
    items.push(...imagesOf(d.message, event.seq, 'assistant'));
    items.push(...toolCallsOf(d.message, event.seq));
    return items.length ? { type: 'message', items } : null;
  }
  // 工具结果：状态（成功/失败）与输出摘要，callId 用来和调用行配对。
  if (event.type === 'tool/result' && d.message) {
    const source = d.message.source || {};
    const parts = (d.message.content || [])
      .map(part => (typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean).join('\n');
    return { type: 'message', items: [{ role: 'tool', phase: 'end', seq: event.seq,
      callId: typeof source.callId === 'string' ? source.callId : undefined,
      name: (typeof source.name === 'string' && source.name)
        || callNames.get(String(source.callId)) || '工具',
      isError: Boolean(d.error) || Boolean(d.message.isError),
      brief: clip(parts, OUTPUT_MAX) }] };
  }
  if (event.type === 'turn/start') return { type: 'working', busy: true };
  if (event.type === 'turn/end') {
    const reason = d.reason?.kind;
    let error;
    if (reason === 'error') error = d.reason.error?.code === 'MISSING_CREDENTIAL'
      ? '此 DSH 实例缺少模型凭据，请在 Mac 上配置模型后重新发送。'
      : '模型未完成回复，请在 Mac 上检查本轮会话。';
    return { type: 'working', busy: false, ...(error ? { error } : {}) };
  }
  return null;
}
function draftText(attempt) {
  const pieces = [];
  for (const record of attempt?.stream || []) {
    if (record.type === 'text-chunks') pieces.push((record.texts || []).join(''));
    if (record.type === 'chunk' && record.chunk?.type === 'text-delta') pieces.push(record.chunk.text);
  }
  return pieces.join('');
}

// 图片行没有正文。按事件投影取出所有消息，以最早的原始记录作为下一页的边界。
function historyPage(frame, cursor = frame.cursor ?? null, running = false) {
  const views = frame.records.map(({ event }) => {
    const view = eventView(event);
    if (view?.items) view.items = view.items.map(item => ({ ...item, at: event.time }));
    return view;
  }).filter(Boolean);
  const working = views.findLast(view => view.type === 'working');
  return {
    messages: views.flatMap(view => view.items || []),
    turnBoundaries: frame.records.map(row => row.event).filter(e => e.type === 'turn/start' || e.type === 'turn/end')
      .map(e => ({seq:e.seq, time:e.time, kind:e.type})),
    cursor, readAt:frame.records.at(-1)?.event?.time,
    beforeSeq: frame.records[0]?.event?.seq ?? null,
    hasMore: frame.hasMore === true,
    busy: working?.busy ?? (running || Boolean(frame.assistantStream?.activeAttempt)),
    ...(working?.error ? { error: working.error } : {}),
  };
}

// Inbox splice offsets include non-user entries, so keep the complete two native arrays
// and filter only when projecting the short, actionable mobile queue.
function mobileQueue(inbox) {
  return ['next-turn', 'next-step'].flatMap(target => (inbox[target] || [])
    .filter(message => message?.id && message.source?.kind === 'user')
    .map(message => ({ id: message.id, target, text: contentText(message),
      hasAttachments: message.content.some(part => part.type !== 'text') })));
}

export function dshAdapter(ctx, workspace) {
  const rpc = () => hostService(ctx, 'typertGateway');
  const peer = () => hostService(ctx, 'connection').browserPeer;
  const isRunning = id => ctx.get?.('agents')?.get(id)?.status === 'running';
  async function snapshot(frame, session, address) {
    const page = historyPage(frame, frame.cursor, isRunning(session));
    if (page.busy && !page.turnBoundaries.length && (!address || address.kind === 'session')) {
      // A long-running turn can begin before the 80-message snapshot.
      try {
        const log = await ctx.get('sessionController').inspect(session);
        const last = log?.events?.findLast(e => e.type === 'turn/end' || e.type === 'turn/start');
        if (last?.type === 'turn/start') page.turnBoundaries.push({seq:last.seq, time:last.time, kind:last.type});
      } catch { /* The host can release the log during a session switch. */ }
    }
    return page;
  }
  function request(method, input, signal) {
    return { namespace: 'session', method, args: { request: input }, peer: peer(), signal };
  }
  return {
    checkPermissionRuntime: () => requirePermissionRuntime(ctx),
    validateInitialModes: (modes, confirmed) => validateInitialModes(ctx, modes, confirmed),
    async initialPermission(sessionId, id, confirmed) {
      const resolved = await ctx.get('sessionController').resolveAgent(sessionId);
      if (!resolved.agent) throw new HttpError(404, '会话不存在');
      await setSessionPermission(ctx, resolved.agent, {id, confirmed}, {initial:true});
    },
    async create(cwd, workspaceId, sessionId, agentPreset) {
      // 手机选了项目就按项目的目录建会话，没选就用插件启动时的默认工作区。
      const result = await rpc().invoke(request('create', { ...(workspaceId ? { workspaceId } : { cwd: cwd || workspace }), ...(sessionId ? { sessionId } : {}), ...(agentPreset ? {agentPreset} : {}) }));
      return result.sessionId;
    },
    /** slash 命令走宿主注册表：不发给模型，执行结果随事件流回来。 */
    async command(sessionId, line) {
      const envelope = await rpc().invoke({ namespace: 'commands', method: 'execute',
        args: { agentId: sessionId, line, submittedAttachments: [] },
        peer: peer() });
      if (envelope?.error) return { handled: false, error: envelope.error };
      return { handled: true, result: envelope?.value ?? envelope ?? null };
    },
    async delivery(sessionId, messageId) {
      const matches = msg => msg?.source?.kind === 'user' && msg.source.rpcId === messageId;
      const agent = ctx.get('agents')?.get(sessionId);
      if ([...(agent?.inbox?.nextTurn || []), ...(agent?.inbox?.nextStep || [])].some(matches)) return true;
      // A disconnected phone may return long after its message fell outside the tail page.
      const controller = ctx.get('sessionController');
      if (!controller?.inspect) throw new Error('宿主无法核对历史回执');
      const observation = await controller.inspect(sessionId);
      if (!Array.isArray(observation?.events)) throw new Error('宿主未返回可核对的会话记录');
      return observation.events.some(({ type, data }) => type === 'user/message' ? matches(data)
        : type === 'agent/inbox/spliced' && data.inserted?.some(matches));
    },
    async send(sessionId, text, messageId, images = [], modelSelection, mode = 'queue') {
      // 图片走 content 块：宿主只认 {type:'image', mediaType, data(base64)}，
      // 走 session.attachment 那条路是「读回图片字节」，不是「发图片」——踩过一次。
      const content = [];
      if (text) content.push({ type: 'text', text });
      for (const image of images) {
        if (image && image.mediaType && image.data) content.push({ type: 'image', mediaType: image.mediaType, data: image.data });
      }
      // This DSH version accepts session model changes separately from prompt admission.
      if (modelSelection) await this.selectModel(sessionId, modelSelection);
      return rpc().invoke(request('prompt', { sessionId, mode, requestId: messageId, content }));
    },
    // P0 的 session/messages：宿主没有单独的 messages 方法，历史就是 follow 的
    // 尾窗口。注意 follow 的 request 不能带 `assistantStream: false`：宿主的 strict
    // codec 会回 gateway/input-invalid（wire field "request" failed boundary
    // validation）。要实时增量时才显式写 `assistantStream: true`，否则省略该键。
    // 首帧提供尾窗口，后续页在这个 cursor 以内按 beforeSeq 向前读。
    // 会话附件：宿主 `session.attachment` 的 request 是 { sessionId, attachment }，附件引用
    // 必须完整（attachmentId/mediaType/bytes/width/height），缺字段会在 strict codec 处被拒。
    // 桌面宿主的会话目录：`session.list` 的 args 是 { _request: {} }（注意下划线），
    // 不是我们 request() 包的 { request }。返回可能是数组，也可能是 { items }。
    // 手机端的「会话列表」必须来自这里，否则只能看到网关自己建过的对话。
    async list() {
      const envelope = await rpc().invoke({ namespace: 'session', method: 'list',
        args: { _request: {} }, peer: peer() });
      if (envelope?.error) throw new Error(envelope.error.message || '宿主会话列表不可用');
      const value = envelope?.value ?? envelope;
      const items = Array.isArray(value) ? value : value?.items;
      if (!Array.isArray(items)) throw new Error('宿主会话列表形状异常');
      return items.filter(item => item && typeof item.sessionId === 'string').map(item => ({
        id: item.sessionId,
        // 标题在投影里（projections.values.title），摘要顶层的 title 通常是空的。
        title: item.projections?.values?.title || (typeof item.title === 'string' ? item.title : ''),
        cwd: typeof item.cwd === 'string' ? item.cwd : '',
        blank: Boolean(item.blank),
        origin: typeof item.origin === 'string' ? item.origin : '',
        updatedAt: Number(item.updatedAt) || 0,
        running: Boolean(item.running),
      }));
    },
    async hasUserMessage(sessionId) {
      const log=await ctx.get('sessionController').inspect(sessionId);
      return log?.events?.some(e=>e.type==='user/message' && e.data?.source?.kind==='user');
    },
    async attach(sessionId, attachment) {
      return rpc().invoke(request('attachment', { sessionId, attachment }));
    },
    async history(sessionId, { limit = 40, beforeSeq, throughSeq, address = {kind:'session',sessionId} } = {}) {
      if (beforeSeq !== undefined) {
        const page = await rpc().invoke(request('page', {
          address, throughSeq, beforeSeq, maxMessages: limit,
        }));
        return historyPage(page, throughSeq);
      }
      const abort = new AbortController();
      try {
        const follow = await rpc().stream(request('follow', {
          address, maxMessages: limit }, abort.signal));
        for await (const frame of follow) {
          if (frame.type === 'snapshot') return snapshot(frame, sessionId, address);
        }
        throw new Error('宿主没有返回会话快照');
      } finally { abort.abort(); }
    },
    // P1：会话管理。参数形状都照宿主 descriptor（见 docs/CONTRACT.md §7），
    // 多一个键或少一个键宿主都会回 gateway/input-invalid。
    async rename(sessionId, title) {
      return rpc().invoke(request('rename', { sessionId, title }));
    },
    async search(query) {
      return rpc().invoke(request('search', { query }));
    },
    async searchHistory(query, after) {
      const all=(await this.list()).filter(c=>!c.blank && c.origin!=='subagent').sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
      const candidates=all.filter(c=>!after||c.id>after), page=candidates.slice(0,12), hits=[];
      for (const c of page) {
        const observed=await ctx.get('sessionController').inspect(c.id);
        for (const e of (observed?.events||[]).toReversed()) {
          const msg=e.type==='assistant/message'?e.data.message:e.type==='user/message'&&e.data.source?.kind==='user'?e.data:null;
          if (!msg) continue;
          const body=contentText(msg), pos=body.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
          if (pos<0) continue;
          hits.push({sessionId:c.id,snippet:body.slice(Math.max(0,pos-40),pos+query.length+70)}); break;
        }
      }
      return {items:hits,hasMore:candidates.length>page.length,after:page.at(-1)?.id};
    },
    async fork(sessionId, atSeq) {
      return rpc().invoke(request('fork', { sessionId, ...(atSeq === undefined ? {} : { atSeq }) }));
    },
    async queue(sessionId, itemId, action) {
      return rpc().invoke(request('updateQueue', { sessionId, itemId, action }));
    },
    // 归档与置顶在宿主是 workspace 命名空间的方法，不是 session。
    async archive(sessionId, archived = true) {
      const method = archived ? 'archiveSession' : 'unarchiveSession';
      return rpc().invoke({ namespace: 'workspace', method, args: { request: { sessionId } },
        peer: peer() });
    },
    async pin(sessionId, pinned = true) {
      const method = pinned ? 'pinSession' : 'unpinSession';
      return rpc().invoke({ namespace: 'workspace', method, args: { request: { sessionId } },
        peer: peer() });
    },
    // 模型目录是宿主全局的一份，args 是空对象（不是 { request }）。
    async models(sessionId) {
      const [catalog, projection] = await Promise.all([
        rpc().invoke({ namespace: 'session', method: 'modelCatalog', args: {}, peer: peer() }),
        sessionId ? rpc().invoke(request('projections', { sessionId })) : null,
      ]);
      const selection = projection?.values?.modelSelection;
      return { ...catalog, current: selection?.next || selection?.lastUsed || catalog.default || null };
    },
    async selectModel(sessionId, { provider, model, reasoningEffort }) {
      const controller = ctx.get('sessionController'), llm = ctx.get('llm');
      const runtime = controller?.agents;
      if (!runtime?.selectForNextRequest || !llm) throw Object.assign(new Error('宿主没有提供会话级模型选择'), { status: 501 });
      const resolved = await controller.resolveAgent(sessionId);
      if (!resolved?.agent) throw Object.assign(new Error('会话不存在'), { status: 404 });
      if (!llm.listProviders().some(p => p.id === provider) || !(await llm.listModels(provider)).some(m => m.id === model)) {
        throw Object.assign(new Error('所选模型已不可用'), { status: 400 });
      }
      const info = await llm.resolveModelInfo(provider, model);
      if (reasoningEffort && !info.reasoning?.efforts?.some(e => e.id === reasoningEffort)) {
        throw Object.assign(new Error('所选模型不支持这个推理等级'), { status: 400 });
      }
      const config = await llm.resolveCallConfig({ provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) });
      const selected = { provider: config.provider, model: config.model, ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}) };
      runtime.selectForNextRequest(resolved.agent, selected);
      return { selected: true, ...selected };
    },
    // session/cancel 打断当前 turn；宿主不确认时由网关的超时状态机兜底。
    async stop(sessionId) {
      return rpc().invoke(request('cancel', { sessionId }));
    },
    async *events(sessionId, signal, address = {kind:'session',sessionId}) {
      const follow = await rpc().stream(request('follow', {
        address, maxMessages: 80, assistantStream: true,
      }, signal));
      let inbox = {};
      for await (const frame of follow) {
        if (frame.type === 'snapshot') {
          const initial = frame.projections?.values?.inbox;
          inbox = { 'next-turn': [...(initial?.['next-turn'] || [])], 'next-step': [...(initial?.['next-step'] || [])] };
          yield { type: 'snapshot', ...await snapshot(frame, sessionId, address), queue: mobileQueue(inbox), draft: draftText(frame.assistantStream?.activeAttempt) };
        } else if (frame.type === 'event') {
          if (frame.event.type === 'agent/inbox/spliced') {
            const { target, start, removedCount, inserted } = frame.event.data;
            if (Array.isArray(inbox[target])) {
              inbox[target].splice(start, removedCount || 0, ...inserted);
              yield { type: 'queue', items: mobileQueue(inbox) };
            }
          }
          if (frame.event.type === 'model/selection' || frame.event.type === 'request/header') yield { type: 'model-changed' };
          if (['feedback/message-put', 'feedback/message-delete'].includes(frame.event.type)) yield { type: 'feedback-changed' };
          const update = eventView(frame.event);
          if (update?.items) for (const [part, item] of update.items.entries()) yield { type: 'message', ...item, part, at: frame.event.time, readAt:frame.event.time };
          else if (update) yield { ...update, readAt:frame.event.time, ...(update.type === 'working' ? {boundarySeq:frame.event.seq} : {}) };
        } else if (frame.type === 'assistant-stream') {
          const part = frame.frame;
          if (part.type === 'start') yield { type: 'draft', text: '' };
          if (part.type === 'chunk' && part.chunk?.type === 'text-delta') yield { type: 'delta', text: part.chunk.text };
          if (part.type === 'chunk' && part.chunk?.type === 'reasoning-delta' && part.chunk.text) {
            yield { type: 'thinking', text: part.chunk.text };
          }
          if (part.type === 'chunk' && part.chunk?.type === 'tool-call-delta' && part.chunk.name) {
            yield { type: 'tool-live', name: part.chunk.name };
          }
        }
      }
    },
  };
}
