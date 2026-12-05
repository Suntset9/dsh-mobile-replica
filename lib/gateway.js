import { extensionFetch } from './extension-requests.js';
import { notificationSession } from '../public/notification-path.js';
import { managementRoutes } from './host-management.js';
import { codexAccess } from './codex/mobile-actions.js';
import { requireAccess, tiers } from './device-access.js';
import { adminChatDevice, permitsAdminAction } from '../public/admin-chat-policy.js';
import { initialModes } from './session-modes.js';
import { readFileSync } from 'node:fs';
import { mobileOrigin, desktopOnly, routeOrigins } from './routes.js';
import { mobileVersion, mobileShellVersion, serveMobileAsset } from './assets.js';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { api, associated, openBox, protocol, seal, unpackBox, uuid } from '../public/protocol.js';
import { projectionTitles } from './titles.js';
import { hostWorkspaceRoots, hostWorkspaces, workspaceFlags } from './paths.js';
import { selectedWorkspace } from './workspace.js';
import { HttpError } from './store.js';

// P0 契约：5 个写端点 + 3 个读端点（health/info 不加密）。
const postRoutes = new Set([...Object.keys(codexAccess), ...managementRoutes, 'sidebar/folds', 'push/status', 'push/test', 'ext/invoke','file/create', 'file/rename', 'question/respond', 'approval/respond', 'pair', 'push/subscribe', 'push/unsubscribe', 'sessions', 'session/new', 'session/send', 'session/stop',
  // P1 会话管理：改名/检索/派生/队列/归档/置顶/切模型。
  'session/rename', 'session/search', 'session/fork', 'session/queue',
  'session/archive', 'session/pin', 'session/select-model',
  // P2 附件与文件：分片上传四步 + 会话附件 + 允许区内读文件（read/stat/session-file 也是 POST，
  // 因为它们带路径与区间参数，塞进查询串会超长且会进代理日志）。
  'upload/begin', 'upload/chunk', 'upload/finish', 'upload/abort',
  'session/attachment', 'session/file', 'file/read', 'file/stat', 'file/delete', 'file/list',
  // slash 命令：宿主注册表执行（/model 之类），不发给模型。
  'command/run',
  // 附件字节：按 attachmentId 从宿主附件库直读（手机画历史里的图片用）。
  'attachment/get',
  // P3（部分）：扩展页托管的管理面。原生 App 需要十条 extension/* API，PWA 只需要
  // 「列清单 / 读 manifest / 写授权」三条 —— 安装与启停就是本地目录。
  'ext/list', 'ext/meta', 'ext/grant', 'ext/revoke',
  // 0.1.x 的 POST RPC 客户端还在装机，双挂到 N2 结束再删。
  'device/access', 'device/restrict', 'session/read', 'create', 'send', 'events']);
const getRoutes = new Set(['question/list', 'approval/list', 'session/delivery','session/messages', 'events/stream', 'models', 'workspace/list', 'push/key']);
const streams = new Set(['events', 'events/stream']);
// 给 LAN 代理与文档用：路由表就是唯一事实源，别再各抄一份白名单。
export const routes = { posts: [...postRoutes], gets: [...getRoutes] };
const freshMs = 120_000;
const stopDefaultMs = 5_000;
// SSE 最长保持时间：到点让客户端重连一次，避免连接永久僵死。
const streamMaxMs = 10 * 60_000;
// 测试里把等待压到几十毫秒，避免用例卡 5 秒。
const stopBudget = () => Number(process.env.REPLICA_STOP_MS) > 0 ? Number(process.env.REPLICA_STOP_MS) : stopDefaultMs;
const limitDefault = 40, limitMax = 200;

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
const bodyDefault = 256 * 1024;
// 分片上传的 base64 片：2MB 原始字节 → 约 2.73MB，留出信封与 JSON 结构的余量。
const bodyUpload = 4 * 1024 * 1024;
// 一条消息最多 4 张图（上游限制），单张 base64 ≤11MB，这里给 24MB 的余量。
const bodyMessage = 40 * 1024 * 1024;
async function bodyOf(req, limit = bodyDefault) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw new HttpError(415, '需要 JSON 请求');
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, '请求体过大');
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new HttpError(400, '请求格式错误'); }
}
/** 本机回环判定：设置页里有 hostId、设备清单和一次性配对码，不能经局域网发出去。 */
function isLoopback(req) {
  const address = req?.socket?.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function localPanelOrigin(headers) {
  const host = headers.host;
  if (typeof host !== 'string' || !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host)) return false;
  const origin = headers.origin;
  if (origin === 'dsh-app://app') return true;
  if (headers['sec-fetch-site'] === 'cross-site') return false;
  return origin === undefined || origin === 'http://' + host || origin === 'https://' + host;
}

export function createGateway(store, host, files, extensions, titles = projectionTitles(), approvals = null, panel = null, push = null, questions = null, management = null, network = null) {
  const version = mobileVersion();
  const shell = mobileShellVersion();
  const epoch = randomUUID();
  const seen = new Map();
  const sends = new Map();
  const creating = new Map();
  const stops = new Map();
  const live = new Set();
  const pushTimers = new Map();
  const timer = setInterval(() => {
    for (const [key, until] of seen) if (until <= Date.now()) seen.delete(key);
    for (const stream of live) if (!stream.active()) stream.abort.abort();
  }, 750);
  timer.unref();

  // GET 没有请求体：信封整个放进查询串，方法已绑定进 AAD，换动词即解密失败。
  async function packetOf(req, method) {
    if (method !== 'GET') {
      // 每条路由自己的体积上限：发消息要带图片（base64 膨胀 1.33 倍），
      // 沿用 256KB 默认值时手机一发照片就是 413。
      const limit = req.action === 'upload/chunk' ? bodyUpload
        : (req.action === 'send' || req.action === 'session/send') ? bodyMessage
          : bodyDefault;
      return { ...(await bodyOf(req, limit)), query: null };
    }
    const query = new URL(req.url, 'http://localhost').searchParams;
    const raw = query.get('box');
    if (!raw) throw new HttpError(400, '缺少请求信封');
    let box;
    try { box = unpackBox(raw); } catch { throw new HttpError(400, '请求信封无效'); }
    return { id: query.get('id'), epoch: query.get('epoch'), device: query.get('device'),
      publicKey: query.get('publicKey') || undefined, box, query };
  }

  async function authorize(action, req, method) {
    req.action = action;
    const packet = await packetOf(req, method);
    if (packet.epoch !== epoch) { throw Object.assign(new HttpError(409, '网关已重启，请重新连接'), { code: 'epoch-changed' }); }
    if (typeof packet.id !== 'string' || !uuid.test(packet.id)) throw new HttpError(400, '请求编号无效');
    const admin = packet.device === adminChatDevice;
    if (admin && (!network?.adminChat || !permitsAdminAction(network.adminChat.status().scope, action)))
      throw new HttpError(403, '后台聊天仅允许查看和收发会话');
    const deviceKey = action === 'pair' || admin ? packet.publicKey : store.device(packet.device)?.publicKey;
    if (typeof deviceKey !== 'string' || !/^[A-Za-z0-9_-]{87}$/.test(deviceKey)) throw new HttpError(401, '设备未配对或已撤销');
    let keys, data;
    try {
      keys = await store.keys(deviceKey);
      data = await openBox(keys.up, associated(epoch, method, action, packet.id, 'request'), packet.box);
    } catch { throw new HttpError(401, '身份校验失败'); }
    if (!Number.isSafeInteger(data?.time)) throw new HttpError(400, '缺少有效的设备时间');
    if (Math.abs(Date.now() - data.time) > freshMs)
      throw Object.assign(new HttpError(409, '设备与 Mac 的时间不同步'), {code:'clock-changed'});
    let active;
    if (admin) {
      active = await network.adminChat.authorize(deviceKey, data.adminGrant);
      // Device-management commands and delegated tools are separate permissions.
      if (!permitsAdminAction(active.scope, action) || (active.scope !== 'workspace' &&
          (data.parent !== undefined || data.queueDraft !== undefined || data.skills !== undefined ||
          (action === 'session/send' && host.slashCommands !== false && data.text?.trim?.().startsWith('/')))))
        throw new HttpError(403, '后台聊天仅允许查看和收发会话');
    }
    const replayKey = deviceKey + ':' + packet.id;
    if (seen.has(replayKey)) throw new HttpError(409, '请求已处理');
    seen.set(replayKey, data.time + freshMs);
    if (!admin && action !== 'pair' && !store.device(packet.device)) throw new HttpError(401, '设备已撤销');
    const encrypt = (value, index = 0) => seal(keys.down, associated(epoch, method, action, packet.id, index), value);
    // Scope draft ownership to the verified browser key, not the shared wire marker.
    return { packet:admin ? {...packet, device:'github:' + deviceKey} : packet, data, encrypt, active };
  }

  function limitOf(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? Math.min(n, limitMax) : limitDefault;
  }

  // stop 不能无限等：宿主不回 turn/end 时，本地放行继续发送，但把「未确认」写进历史标记。
  async function stopSession(session) {
    store.ensure(session);
    const entry = { at: Date.now(), confirmed: false };
    stops.set(session, entry);
    let timerId;
    const timeout = new Promise(resolve => { timerId = setTimeout(() => resolve('timeout'), stopBudget()); });
    const attempt = Promise.resolve().then(() => host.stop(session)).then(
      () => { entry.confirmed = true; return 'ok'; },
      error => { entry.error = error?.message || String(error); return 'error'; });
    const outcome = await Promise.race([attempt, timeout]).finally(() => clearTimeout(timerId));
    if (outcome === 'timeout') {
      return { stopped: false, unconfirmed: true,
        hint: '宿主未在 5 秒内确认中断。已放行继续发送，会话历史会标注这次中断未确认。' };
    }
    if (outcome === 'error') { stops.delete(session); throw new HttpError(502, '宿主没有接受中断请求'); }
    entry.confirmed = Date.now();
    return { stopped: true };
  }

  function queueForDevice(frame, tier) {
    if (host.engine !== 'codex' || !['readonly','approve'].includes(tier)) return frame;
    const key = frame.type === 'queue' ? 'items' : 'queue';
    if (!frame[key]?.length) return frame;
    return {...frame,[key]:frame[key].map(row=>({...row,readOnly:true}))};
  }
  async function stream(action, data, packet, res, encrypt, address, adminActive) {
    if (!data.parent) store.ensure(data.session);
    const abort = new AbortController();
    const active = adminActive || (() => !!store.device(packet.device));
    const entry = { active, abort, session: data.session };
    live.add(entry);
    res.on('close', () => abort.abort());
    const finish = () => res.end();
    abort.signal.addEventListener('abort', finish, { once: true });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    let index = 0;
    const heartbeat = setInterval(() => { if (!res.writableNeedDrain) res.write(': ping\n\n'); }, 15_000);
    try {
      for await (const raw of host.events(data.session, abort.signal, address)) {
        if (abort.signal.aborted || !active()) break;
        // 中断未确认是网关本地判定，宿主快照里没有这一位，随帧补齐。
        const stop = stops.get(data.session);
        const frame = raw.type === 'snapshot' && stop ? { ...raw, stop: { at: stop.at, confirmed: Boolean(stop.confirmed) } } : raw;
        const box = await encrypt(queueForDevice(frame,adminActive ? adminActive.scope === 'workspace' ? 'full' : adminChatDevice : store.device(packet.device)?.tier), index++);
        if (abort.signal.aborted || !active()) break;
        if (!res.write('data: ' + JSON.stringify(box) + '\n\n')) await once(res, 'drain', { signal: abort.signal });
      }
    } catch {
      if (!abort.signal.aborted) {
        res.write('data: ' + JSON.stringify(await encrypt({ type: 'error', text: '会话流中断，请重连。' }, index)) + '\n\n');
        abort.abort();
      }
    }
    // 宿主的事件游标在没有活动轮次时会「首帧快照后结束」。SSE 不能跟着关：
    // 客户端会把正常结束当成断线，于是每秒重连一次（真机实测 2 次/秒）。
    // 所以这里保持连接，只发心跳，直到客户端断开或到达上限。
    if (!abort.signal.aborted) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, streamMaxMs);
        timer.unref?.();
        abort.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
    try {
      // 保持段落的收尾走同一个 finally
    } finally {
      clearInterval(heartbeat);
      live.delete(entry);
      abort.abort();
    }
  }

  async function apiCall(action, req, res, method) {
    const { packet, data, encrypt, active } = await authorize(action, req, method);
    const tier = active ? (active.scope === 'workspace' ? 'full' : adminChatDevice) : action === 'pair' ? null : store.device(packet.device)?.tier || 'standard';
    if (action !== 'pair' && action !== 'device/restrict') requireAccess(tier, action);
    if (host.actions && !host.actions.has(action)) throw new HttpError(501, '当前会话引擎尚未提供这项功能');
    const guardCommand = line => {
      if (/^\/permission[\t\n\r ]+\S/.test(line.trim())) {
        requireAccess(tier, 'permission/select');
        if (!host.checkPermissionRuntime) throw new HttpError(501,'Mac 未启用访问模式');
        host.checkPermissionRuntime();
      }
    };
    let childAddress;
    if (data.parent !== undefined && (streams.has(action) || action === 'session/messages')) {
      if (!management || !data.parent) throw new HttpError(400,'请选择父会话');
      const {items} = await management('subagent/list',{session:data.parent},packet.device);
      const child = items.find(c => (c.childSessionId || c.sessionId || c.id) === data.session);
      if (!child) throw new HttpError(404,'这条会话没有该子代理');
      childAddress = {kind:'subagent',parentSessionId:data.parent,childSessionId:data.session,mode:child.mode || 'unknown'};
    }
    if (streams.has(action)) return stream(action, data, packet, res, encrypt, childAddress, active);
    let result;
    switch (action) {
      case 'pair':
        result = { device: store.enroll(data.secret, packet.publicKey, data.name) };
        if (network) Object.assign(result,network.descriptor(store.device(result.device)?.tier || 'standard'));
        if (host.engine === 'codex') result.tier = store.device(result.device)?.tier || 'standard';
        break;
      case 'sidebar/folds': {
        const changes = Object.entries(data.changes || {});
        if (changes.length && !['standard','full'].includes(tier)) throw new HttpError(403,'此设备的折叠偏好仅保存在本机');
        if (changes.length > 512) throw new HttpError(400,'折叠项过多');
        const folded = new Set(store.setting('sidebar-folds') || []);
        for (const [key, value] of changes) {
          let pair;
          try { pair = JSON.parse(key); } catch {}
          if (key.length > 1200 || !Array.isArray(pair) || pair.length !== 2 ||
              !['work','archived'].includes(pair[0]) || !(pair[1] === null || typeof pair[1] === 'string') ||
              typeof value !== 'boolean') throw new HttpError(400,'无效的工作区折叠项');
          if (value) folded.add(key); else folded.delete(key);
        }
        result = {folded: [...folded].slice(-512)};
        if (changes.length) store.setting('sidebar-folds',result.folded);
        break;
      }
      case 'device/access': result = { tier }; break;
      case 'device/restrict': {
        const tier = store.device(packet.device)?.tier || 'standard';
        if (!tiers.includes(data.tier) || tiers.indexOf(data.tier) > tiers.indexOf(tier)) throw new HttpError(403, '提高权限需在 Mac 上操作');
        result = store.setTier(packet.device, data.tier); break;
      }
      case 'session/read': {
        if(host.noteRead) await host.noteRead(data.session);
        result = { readAt: store.noteRead({ [data.session]: data.at })[data.session] || 0 }; break;
      }
      case 'sessions': {
        // 手机看到的是「这台 Mac 的会话」，所以先问宿主要目录，再用网关自己的元数据
        // （手动改过的标题、置顶、创建时间）覆盖上去。宿主不可用时退回本地列表。
        const local = new Map(store.chats().map(chat => [chat.id, chat]));
        // 置顶/归档：桌面侧边栏的登记才是权威（我们自己的 mark 只做兜底）。
        const flags = host.workspaceFlags ? host.workspaceFlags() : workspaceFlags();
        const readAt = store.readWatermarks();
        const hiddenArchives=new Set(store.setting('hidden-archives') || []);
        let remote = null;
        try { remote = await host.list(); } catch (error) { if (host.engine) throw error; remote = null; }
        const saved = chat => chat.messaged || chat.named || chat.pinned || chat.archived || (chat.title && chat.title !== '新对话');
        if (!remote) { result = { chats: [...local.values()].filter(saved) }; break; }
        const rows = [];
        for (const item of remote) {
          const known = local.get(item.id);
          const archived = flags.archived.has(item.id) || item.archived === true;
          if(archived && hiddenArchives.has(item.id))continue;
          const flagged = flags.pinned.has(item.id) || archived || known?.pinned || known?.archived;
          if (item.origin === 'subagent') continue;
          // Older releases registered a chat on tapping New. A stored creation time alone does not establish a conversation.
          const renamed = known && (!item.desktop || known.named) && known.title && known.title !== '新对话' ? known.title : '';
          const titled = (item.desktop && item.title) || renamed || item.title || titles.titleOf(item.id);
          const meaningful = titled && titled !== '新对话';
          if (!flagged && !known?.messaged && !known?.named && !item.running && !meaningful) {
            if (item.blank || !known || !(await host.hasUserMessage?.(item.id).catch(()=>false))) continue;
            store.mark(item.id,{messaged:true});
          }
          const finalTitle = titled || (known?.messaged || item.blank === false ? '对话' : '新对话');
          rows.push({
            id: item.id,
            title: finalTitle,
            cwd: item.cwd, ...(typeof item.nativeUnread==='boolean' ? {nativeUnread:item.nativeUnread} : {}), ...(item.section ? {section:item.section} : {}), readAt: readAt[item.id] || 0,
            created: item.createdAt || known?.created || item.updatedAt || Date.now(),
            // 排序权重以宿主的 updatedAt 为准：网关自己记的 created 只做兜底，
            // 否则刚建的会话会因为「创建时间更大」盖过真正有更新的桌面会话。
            updatedAt: item.updatedAt || known?.created || 0,
            running: Boolean(item.running) || [...sends.keys()].some(key => key.startsWith(item.id + ':')),
            pinned: item.desktop ? item.pinned === true : flags.pinned.has(item.id) || item.pinned === true || Boolean(known?.pinned),
            archived: item.desktop ? archived : archived || Boolean(known?.archived),
            ...(item.readOnly ? { readOnly: true } : {}),
            ...(item.desktop ? { desktopChat: true } : {}),
            host: true,
          });
          local.delete(item.id);
        }
        // 宿主目录是权威的：网关本地有、宿主里没有的行属于「换过数据根留下的孤儿」，
        // 点进去只会 404，所以不列出来（元数据仍留在磁盘上，不删）。
        if (!host.engine && remote.length === 0) for (const chat of local.values()) if (saved(chat)) rows.push({ ...chat, host: false });
        rows.sort((a, b) => (b.updatedAt || b.created) - (a.updatedAt || a.created));
        result = { chats: rows };
        if (active?.scope === 'chat' && data.workspaceNavigation === true) {
          const ids = new Set(rows.map(row => row.id)), paths = new Set(rows.map(row => row.cwd).filter(Boolean));
          const registry = host.workspaces ? await host.workspaces() : hostWorkspaces();
          const items = [];
          for (const group of registry.items) {
            const sessionIds = (group.sessionIds || []).filter(id => ids.has(id));
            if (group.nativeProject && !sessionIds.length) continue;
            const path = paths.has(group.path) ? group.path : undefined;
            if (path || sessionIds.length) items.push({id:group.id,name:group.name,path,sessionIds,
              default:group.default, nativeProject:group.nativeProject, recent:group.recent, readOnly:group.readOnly || !path});
          }
          result.navigation = {items,defaultId:items.find(item => item.default)?.id || null};
        }
        break;
      }
      case 'create': case 'session/new': {
        // 手机端可以指定在哪个工作区新建；路径必须是宿主登记过的，否则就是拿手机当跳板写任意目录。
        const workspace = host.resolveWorkspace ? await host.resolveWorkspace(data.cwd) : await selectedWorkspace(data.cwd, store.workspace);
        const modes = initialModes(data);
        if (modes.agentPreset) requireAccess(tier, 'preset/select');
        if (modes.permissionPreset) requireAccess(tier, 'permission/select');
        if ((modes.agentPreset || modes.permissionPreset) && (!data.requestId || !host.validateInitialModes))
          throw new HttpError(400, '选择会话模式需要有效的首次发送编号');
        if (!data.requestId) { result = store.addChat(await host.create(workspace.path, workspace.id)); break; }
        if (!uuid.test(data.requestId)) throw new HttpError(400, '新会话编号无效');
        const id = 'session-' + data.requestId;
        if ((modes.agentPreset || modes.permissionPreset) && !store.sendReceipt('new-session', data.requestId)?.accepted)
          await host.validateInitialModes(modes, data.confirmedPermission);
        const receipt = store.reserveSend('new-session', data.requestId, workspace.path, modes);
        if (receipt.accepted) { result = store.chat(id); break; }
        if (!creating.has(id)) {
          const create = async () => {
            const existing = receipt.existing && (await host.list()).find(chat => chat.id === id);
            if (existing && existing.cwd !== workspace.path) throw new HttpError(409, '新会话的工作区不一致');
            if (!existing && await host.create(workspace.path, workspace.id, id, modes.agentPreset) !== id) throw new HttpError(409, '宿主未能恢复指定的新会话');
            if (modes.permissionPreset) await host.initialPermission(id, modes.permissionPreset, data.confirmedPermission);
            const chat = store.ensure(id);
            store.confirmSend('new-session', data.requestId);
            return chat;
          };
          creating.set(id, Promise.resolve().then(create).finally(() => creating.delete(id)));
        }
        result = await creating.get(id);
        break;
      }
      case 'send': case 'session/send': {
        const { session, text, messageId, modelSelection, mode = 'queue' } = data;
        if (!['queue', 'steer'].includes(mode)) throw new HttpError(400, '投递方式无效');
        const skills=data.skills, expectedTurn=data.expectedTurn;
        if(skills!==undefined && (host.engine!=='codex' || !Array.isArray(skills) || skills.length>12 || new Set(skills).size!==skills.length || skills.some(k=>typeof k!=='string' || !/^[a-f0-9]{64}$/.test(k)))) throw new HttpError(400,'无效的技能选择');
        if(expectedTurn!==undefined && (host.engine!=='codex' || mode!=='steer' || typeof expectedTurn!=='string' || !expectedTurn || expectedTurn.length>160)) throw new HttpError(400,'无效的引导轮次');
        let draft;
        if (data.queueDraft !== undefined) {
          const ref = data.queueDraft;
          if (!host.capabilities?.queueDrafts || !ref || ref.id !== messageId || !uuid.test(ref.id || '') ||
              !Array.isArray(ref.omit) || ref.omit.some(i => !Number.isSafeInteger(i) || i < 0)) throw new HttpError(400,'无效的队列草稿');
          draft = {id:ref.id,omit:ref.omit,device:packet.device};
        }
        store.ensure(session);
        const images = Array.isArray(data.images) ? data.images : [];
        for (const image of images) {
          if (!image || typeof image.mediaType !== 'string' || typeof image.data !== 'string') throw new HttpError(400, '图片块缺少 mediaType 或内容');
          if (!/^image\/(png|jpeg|webp|gif)$/.test(image.mediaType)) throw new HttpError(400, '不支持的图片类型');
          if (image.data.length > 11 * 1024 * 1024) throw new HttpError(413, '单张图片过大');
        }
        // 上游 session/prompt 本身不限张数（只有类型与 data/uploadId 校验），
        // 「四张」是原 App 客户端自己定的，这里给到十张。
        if (images.length > 10) throw new HttpError(400, '一次最多十张图片');
        const total = images.reduce((sum, image) => sum + image.data.length, 0);
        if (total > 30 * 1024 * 1024) throw new HttpError(413, '这批图片加起来太大了（超过 30MB），少选几张');
        // 只有图片没有文字也是合法一发；两者都空才是空消息。
        if (typeof text !== 'string' || (!text.trim() && !images.length && !draft && !skills?.length) || Buffer.byteLength(text) > 24_000 || !uuid.test(messageId || '')) {
          throw new HttpError(400, '消息为空、过长或缺少发送编号');
        }
        const key = session + ':' + messageId;
        if (host.slashCommands !== false && !images.length) guardCommand(text);
        const receipt = store.reserveSend(session, messageId, text, { mode, images, modelSelection, ...(draft ? {draft} : {}), ...(skills?.length ? {skills} : {}), ...(expectedTurn ? {expectedTurn} : {}) });
        if (receipt.accepted) { result = receipt.result || { accepted: true, messageId }; break; }
        if (!sends.has(key)) {
          const deliver = async () => {
            const command = host.slashCommands !== false && !images.length && text.trim().startsWith('/');
            let delivered = false;
            if (receipt.existing) {
              if (command || !host.delivery) throw new HttpError(409, '上次投递仍待核对，请查看会话记录');
              delivered = await host.delivery(session, messageId);
            }
            let answer = { accepted: true, messageId };
            if (command) answer = { session, command: true, ...await host.command(session, text.trim()) };
            else if (!delivered) await host.send(session, text, messageId, images, modelSelection, mode, ...(skills?.length || expectedTurn ? [draft,skills,expectedTurn] : draft ? [draft] : []));
            store.confirmSend(session, messageId, command ? answer : undefined);
            if (draft) host.releaseQueueDraft(session,draft);
            store.mark(session, { messaged: true });
            if (!command && text) store.title(session, text);
            return answer;
          };
          sends.set(key, Promise.resolve().then(deliver).finally(() => sends.delete(key)));
        }
        result = await sends.get(key);
        break;
      }
      case 'session/delivery': {
        const { session, messageId } = data;
        if (typeof session !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(session) || !uuid.test(messageId || '')) throw new HttpError(400, '投递编号或会话无效');
        const receipt = store.sendReceipt(session, messageId);
        if (!receipt) result = { state: 'missing' };
        else if (receipt.accepted) result = { state: 'accepted', ...(receipt.result ? { result: receipt.result } : {}) };
        else if (sends.has(session + ':' + messageId)) result = { state: 'pending' };
        else if (await host.delivery?.(session, messageId)) {
          store.confirmSend(session, messageId);
          result = { state: 'accepted' };
        } else result = { state: host.delivery ? 'unconfirmed' : 'unknown' };
        break;
      }
      case 'session/messages': {
        const { session, beforeSeq, throughSeq } = data;
        if (!data.parent) store.ensure(session);
        if (beforeSeq !== undefined || throughSeq !== undefined) {
          if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0 || !Number.isSafeInteger(throughSeq) || throughSeq < beforeSeq) {
            throw new HttpError(400, '历史分页位置无效');
          }
        }
        const limit = limitOf(data.limit);
        const page = await host.history(session, { limit, beforeSeq, throughSeq, ...(childAddress ? {address:childAddress} : {}) });
        const stop = stops.get(session);
        result = { ...queueForDevice(page,tier), hasMore: page.hasMore ?? (page.messages.length >= limit), limit,
          ...(stop ? { stop: { at: stop.at, confirmed: Boolean(stop.confirmed) } } : {}) };
        break;
      }
      case 'session/stop': result = await stopSession(data.session); break;
      // ── P1 会话管理 ──────────────────────────────────────────────
      case 'session/rename': {
        const title = typeof data.title === 'string' ? data.title.trim() : '';
        if (!title || title.length > 200) throw new HttpError(400, '标题为空或过长（上限 200 字）');
        store.ensure(data.session);
        await host.rename(data.session, title);
        store.rename(data.session, title);
        result = { session: data.session, title };
        break;
      }
      case 'session/search': {
        const query = typeof data.query === 'string' ? data.query.trim() : '';
        if (!query) throw new HttpError(400, '搜索关键词为空');
        if (query.length > 200) throw new HttpError(400, '搜索关键词过长（上限 200 字）');
        // 宿主只回 { items:[{sessionId,snippet}], hasMore }，标题要 App 回自己的列表取。
        // 本部署的宿主把 session-query 索引配成 openAt=never，检索会报错而不是空结果：
        // 如实回 501，让客户端能区分「没命中」与「这台宿主没开正文检索」。
        let found;
        try { found = host.engine==='codex' ? await host.search(query,data.after,data.archived===true) :
          data.after && host.searchHistory ? await host.searchHistory(query,data.after) : await host.search(query); }
        catch (error) {
          if (/search is disabled|session search failed/i.test(error.message || '')) {
            if (host.searchHistory) found = await host.searchHistory(query);
            else throw Object.assign(new HttpError(501, '这台宿主没有开启会话正文检索（session-query 的 openAt 是 never）'),
              { code: 'search-disabled' });
          } else throw error;
        }
        const items = Array.isArray(found?.items) ? found.items : [];
        result = { items: items.filter(item => item && typeof item.sessionId === 'string')
          .map(item => ({ sessionId: item.sessionId, snippet: typeof item.snippet === 'string' ? item.snippet : '' })),
          hasMore: Boolean(found?.hasMore), ...(found?.after ? { after:found.after } : {}) };
        break;
      }
      case 'session/fork': {
        if (data.atSeq !== undefined && !(Number.isSafeInteger(data.atSeq) && data.atSeq >= 0)) {
          throw new HttpError(400, 'atSeq 必须是非负整数');
        }
        store.ensure(data.session);
        const created = await host.fork(data.session, data.atSeq, data.turnId);
        const id = created?.sessionId ?? created?.id ?? (typeof created === 'string' ? created : null);
        if (!id) throw new HttpError(502, '宿主没有返回派生会话的编号');
        const forked = store.addChat(id);
        result = { session: forked.id, from: data.session, atSeq: data.atSeq ?? null };
        break;
      }
      case 'session/queue': {
        if (typeof data.itemId !== 'string' || !data.itemId) throw new HttpError(400, '缺少队列条目编号');
        const kind = typeof data.action === 'string' ? data.action : data.action?.kind;
        let action;
        if (kind === 'edit') {
          const content = data.action.content;
          if (!Array.isArray(content) || !content.length || content.some(p => p?.type !== 'text' || typeof p.text !== 'string') ||
              (host.engine !== 'codex' && !content.some(p => p.text.trim())) || content.reduce((n, p) => n + p.text.length, 0) > 24000) {
            throw new HttpError(400, '请输入有效的排队消息正文');
          }
          action = { kind, content: content.map(p => ({ type: 'text', text: p.text })) };
        } else if (host.capabilities?.queueDrafts && ['take','discardDraft'].includes(kind) && uuid.test(data.action.draftId || '') &&
            (kind !== 'take' || /^[\w-]{43}$/.test(data.action.revision || ''))) {
          action = {kind,draftId:data.action.draftId,device:packet.device};
        } else if (kind === 'move' && host.engine === 'codex' && [-1,1].includes(data.action.offset) &&
            typeof data.action.neighbor === 'string' && data.action.neighbor.length <= 128) {
          action = { kind, offset: data.action.offset, neighbor: data.action.neighbor };
        } else if (kind === 'remove' || kind === 'steer' || kind === 'promote') {
          action = { kind: kind === 'promote' ? 'steer' : kind };
        } else throw new HttpError(400, '队列动作无效');
        if (host.engine === 'codex' && typeof data.action === 'object') {
          if ('revision' in data.action) {
            if (typeof data.action.revision !== 'string' || !/^[\w-]{43}$/.test(data.action.revision)) throw new HttpError(400,'队列版本无效');
            action.revision = data.action.revision;
          }
          if ('turnId' in data.action) {
            const turn = data.action.turnId;
            if (turn !== null && (typeof turn !== 'string' || !/^[\w-]{1,128}$/.test(turn))) throw new HttpError(400,'轮次编号无效');
            action.turnId = turn;
          }
        }
        try { result = await host.queue(data.session, data.itemId, action); }
        catch (error) {
          if (['session/queue-item-not-found', 'session/steer-unavailable'].includes(error.code)) {
            throw new HttpError(409, '这条消息已经被处理或当前轮次已结束');
          }
          throw error;
        }
        break;
      }
      case 'session/archive': {
        if (data.archived !== undefined && typeof data.archived !== 'boolean') throw new HttpError(400, 'archived 必须是布尔值');
        const archived = data.archived !== false;
        await host.archive(data.session, archived);
        store.mark(data.session, { archived });
        result = { session: data.session, archived };
        break;
      }
      case 'session/pin': {
        if (data.pinned !== undefined && typeof data.pinned !== 'boolean') throw new HttpError(400, 'pinned 必须是布尔值');
        const pinned = data.pinned !== false;
        await host.pin(data.session, pinned);
        store.mark(data.session, { pinned });
        result = { session: data.session, pinned };
        break;
      }
      // 工作区列表直接读宿主登记，不经过宿主的 RPC：手机上「在哪个项目里新建」要有名字可选。
      case 'workspace/list': {
        if (host.workspaces) { result = await host.workspaces(); break; }
        const registry = hostWorkspaces();
        result = { items: registry.items, defaultId: registry.defaultId, roots: hostWorkspaceRoots() };
        break;
      }
      case 'models': {
        const catalog = await host.models(data.session,host.engine === 'codex' ? data.cwd : undefined);
        result = { ...(catalog && typeof catalog === 'object' ? catalog : {}), session: data.session ?? null };
        break;
      }
      case 'session/select-model': {
        const modelId = data.model || data.modelId;
        const providerId = data.provider || data.providerId;
        if (typeof data.session !== 'string' || !data.session) throw new HttpError(400, '请选择会话');
        if (typeof providerId !== 'string' || !providerId) throw new HttpError(400, '缺少模型提供方');
        if (typeof modelId !== 'string' || !modelId) throw new HttpError(400, '缺少模型名');
        result = await host.selectModel(data.session, { provider: providerId, model: modelId,
          ...(host.engine === 'codex' && Object.hasOwn(data,'serviceTier') ? {serviceTier:data.serviceTier} : {}),
          ...(typeof data.reasoningEffort === 'string' && data.reasoningEffort ? { reasoningEffort: data.reasoningEffort } : {}) });
        break;
      }
      // ── P3（部分）扩展页 ─────────────────────────────────────────
      case 'ext/list': {
        if (!extensions) throw new HttpError(501, '这个网关没有配置扩展托管');
        result = { items: (await extensions.list()).map(({ dir, source, ...rest }) => rest) };
        break;
      }
      case 'ext/invoke': {
        if (!extensions) throw new HttpError(501,'未加载扩展托管');
        const meta=await extensions.meta(data.slug), cap=data.cap, args=data.args || {};
        if (!meta.capabilities.includes(cap) || !meta.granted.includes(cap)) throw new HttpError(403,'扩展能力尚未授权');
        if (cap === 'net.fetch') { result=await extensionFetch(args.url,meta.origins || []); break; }
        const operation=cap === 'host.data' ? {models:'models',plugins:'plugins/list',stats:'session/stats'}[args.operation]
          : cap === 'host.action' && args.operation === 'rename' ? 'session/rename' : null;
        if (!operation) throw new HttpError(400,'不支持这个扩展操作');
        requireAccess(tier,operation);
        if (operation === 'models') result=await host.models(data.session);
        else if (operation === 'session/rename') {
          if (!data.session || typeof args.title!=='string'||!args.title.trim()||args.title.length>200) throw new HttpError(400,'会话或标题无效');
          await host.rename(data.session,args.title);store.ensure(data.session);store.rename(data.session,args.title);result={ok:true};
        } else result=await management(operation,{session:data.session});
        break;
      }
      case 'ext/meta': {
        if (!extensions) throw new HttpError(501, '这个网关没有配置扩展托管');
        const { dir, ...meta } = await extensions.meta(data.slug);
        result = { ...meta, url: `/ext/${meta.slug}/${meta.entry}` };
        break;
      }
      case 'ext/grant': {
        if (!extensions) throw new HttpError(501, '这个网关没有配置扩展托管');
        result = await extensions.grant(data.slug, data.capabilities);
        break;
      }
      case 'ext/package': { result=await extensions.bundle(data.slug); break; }
      case 'ext/revoke': {
        if (!extensions) throw new HttpError(501, '这个网关没有配置扩展托管');
        result = await extensions.revoke(data.slug);
        break;
      }
      // ── P2 附件与文件 ────────────────────────────────────────────
      case 'upload/begin': {
        if (!files) throw new HttpError(501, '这个网关没有配置文件通道');
        result = await files.begin(data);
        break;
      }
      case 'upload/chunk': {
        if (!files) throw new HttpError(501, '这个网关没有配置文件通道');
        result = await files.chunk(data);
        break;
      }
      case 'upload/finish': {
        if (!files) throw new HttpError(501, '这个网关没有配置文件通道');
        result = await files.finish(data);
        break;
      }
      case 'upload/abort': {
        if (!files) throw new HttpError(501, '这个网关没有配置文件通道');
        result = await files.abort(data);
        break;
      }
      case 'attachment/get': {
        // 宿主附件库就是按哈希存的普通文件，同机直读，不必再问宿主（问一次要等它把整张
        // 读成 base64，主线程忙时手机一个字节都收不到）。
        const attachmentId = typeof data.attachmentId === 'string' ? data.attachmentId : '';
        if (!attachmentId) throw new HttpError(400, '需要 attachmentId');
        result = await files.readAttachment(attachmentId);
        break;
      }
      case 'question/list': case 'question/respond': {
        if (!questions) throw new HttpError(501, '宿主没有提供提问通道');
        if (typeof data.session !== 'string' || !data.session) throw new HttpError(400, '请选择要回答的会话');
        result = action === 'question/list'
          ? { items: await questions.list(data.session, packet.device, tier) }
          : await questions.respond(data.session, data.id, data.answers, tier);
        break;
      }
      case 'approval/list': {
        if (data.session) await host.observeApprovals?.(data.session);
        result = { items: approvals?.list(data.session, packet.device) || [] };
        break;
      }
      case 'push/status':
        result = { available: !!push, subscriptions: push?.count(packet.device, data.endpoint) || 0,
          lastTest: push?.lastTest(packet.device, data.endpoint) || null };
        break;
      case 'push/test': {
        const device = packet.device;
        const endpoint = data.endpoint;
        if (!push?.count(device, endpoint)) throw new HttpError(409, '请先在这台设备开启后台推送');
        const notification = {title:'DSH Mobile 通知测试',body:'点按返回手机网关',tag:'mobile-push-test',
          sessionId:typeof data.session === 'string' && /^session-[\w-]{1,100}$/.test(data.session) ? data.session : ''};
        const test = { id: randomUUID(), at: Date.now(), state: 'scheduled' };
        clearTimeout(pushTimers.get(device));
        pushTimers.delete(device);
        push.recordTest(device, test, endpoint);
        const sendTest = async () => {
          if (!store.device(device)) return { sent: 0, dead: 0, total: 0 };
          const responses = [];
          const counts = await push.notify(notification, device, endpoint, response => responses.push(response));
          if (push.lastTest(device)?.id === test.id) {
            const state = counts.sent ? 'accepted' : counts.dead ? 'expired' : 'failed';
            const response = responses.find(r => r.status >= 200 && r.status < 300) || responses[0];
            push.recordTest(device, { ...test, at: Date.now(), state, ...response, ...counts }, endpoint);
          }
          return counts;
        };
        if (data.delaySeconds === 10) {
          const task = setTimeout(() => {
            pushTimers.delete(device);
            void sendTest().catch(() => console.warn('未能完成本机推送测试'));
          },10000);
          task.unref();
          pushTimers.set(device,task);
          result = {scheduled:true,delaySeconds:10};
        } else result = await sendTest();
        break;
      }
      case 'push/subscribe': {
        if (!push) throw new HttpError(501, '这个网关没有配置推送');
        result = push.subscribe({ endpoint: data.endpoint, keys: data.keys, agent: data.agent, device: packet.device });
        break;
      }
      case 'push/unsubscribe': {
        if (!push) throw new HttpError(501, '这个网关没有配置推送');
        result = push.unsubscribe(String(data.endpoint || ''), packet.device);
        break;
      }
      case 'push/key': {
        result = { publicKey: push ? push.publicKey() : null, count: push ? push.count() : 0 };
        break;
      }
      case 'approval/respond': {
        if (!approvals) throw new HttpError(501, '这个网关没有装审批桥');
        const id = String(data.id || '');
        const outcome = String(data.outcome || '');
        if (!id) throw new HttpError(400, '缺少审批编号');
        try { result = approvals.respond(id, outcome, data.session); }
        catch (error) { throw new HttpError(error.status || 400, error.message); }
        break;
      }
      case 'command/run': {
        // 显式命令端点：手机点命令面板时直接走这条，不必伪装成一条消息。
        const session = String(data.session || '');
        const line = String(data.line || '').trim();
        if (!session) throw new HttpError(400, '缺少会话');
        if (!line.startsWith('/') || line.length > 400) throw new HttpError(400, '命令要以 / 开头');
        guardCommand(line);
        store.ensure(session);
        result = { session, command: true, ...(await host.command(session, line)) };
        break;
      }
      case 'session/attachment': {
        // 宿主只认完整附件引用：{attachmentId, mediaType, bytes, width, height}，少一个字段
        // 会在 strict codec 的 parse 阶段被挡回（400），而客户端往往把 400 当「图片没了」。
        const attachment = data.attachment;
        if (!attachment || typeof attachment.attachmentId !== 'string' || !attachment.attachmentId) {
          throw new HttpError(400, '需要完整的附件引用');
        }
        if (typeof attachment.mediaType !== 'string' || !attachment.mediaType) throw new HttpError(400, '附件缺少 mediaType');
        if (!Number.isInteger(Number(attachment.bytes))) throw new HttpError(400, '附件缺少字节数');
        store.ensure(data.session);
        result = await host.attach(data.session, attachment);
        break;
      }
      case 'session/file': {
        if (!files) throw new HttpError(501, '这个网关没有配置文件通道');
        store.ensure(data.session);
        result = await files.read(data);
        break;
      }
      case 'file/read': {
        if (!files) throw new HttpError(501, '这个网关没有配置文件通道');
        result = await files.read(data);
        break;
      }
      case 'file/list': {
        result = await files.list(data);
        break;
      }
      case 'file/delete': {
        if (!files) throw new HttpError(501, '这个网关没有配置文件通道');
        result = await files.remove(data);
        break;
      }
      case 'file/stat': {
        if (!files) throw new HttpError(501, '这个网关没有配置文件通道');
        result = await files.stat(data);
        break;
      }
      case 'file/create': case 'file/rename': result = await files[action.split('/')[1]](data); break;
      default:
        if (network && action === 'routes/list') {
          if (data.announce === true && !active) await network.publish();
          const descriptor = network.descriptor(active ? 'readonly' : tier);
          result = active ? {items:descriptor.items, label:descriptor.label, tier} : descriptor;
          if (host.engine === 'codex') result = {...result,tier};
          if (data.lanCertificate === true && host.capabilities?.lanCertificate) {
            const certificate = panel?.certificate?.();
            if (!certificate) throw new HttpError(404,'这台电脑的局域网证书尚未生成');
            result = {...result,lanCertificate:certificate.toString('base64')};
          }
          break;
        }
        if ((!managementRoutes.includes(action) && !(host.engine==='codex' && Object.hasOwn(codexAccess,action))) || !management) throw new HttpError(501,'宿主没有提供这项能力');
        result = await management(action,action==='codex/history-edit'?{...data,device:packet.device}:data,packet.device);
        if (action === 'session/turns') result.canWrite = ['standard','full'].includes(tier);

    }
    const box = await encrypt(result);
    if (active && !active()) throw new HttpError(403, '后台聊天授权已失效');
    json(res, 200, box);
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      if (path === '/m' && req.method === 'GET') { res.writeHead(302, { Location: '/m/' }); res.end(); return; }
      if (desktopOnly(path) && (!panel || !isLoopback(req) || !localPanelOrigin(req.headers)))
        throw new HttpError(403, '设置页仅限 Mac 本机同源访问');
      if (path.startsWith('/m/panel/')) {
        const action = path.slice('/m/panel/'.length);
        if (action === 'lan-certificate' && req.method === 'GET') {
          const cert=panel.certificate?.();
          if (!cert) throw new HttpError(404,'局域网证书尚未生成');
          res.writeHead(200,{'Content-Type':'application/pkix-cert','Content-Disposition':'attachment; filename="DSH-Mobile-LAN.cer"','Cache-Control':'no-store'});
          return res.end(cert);
        }
        if (action === 'codex-service') {
          if (req.method !== 'POST') throw new HttpError(405,'启停服务需要 POST');
          if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw new HttpError(415,'需要 JSON');
          const input = await bodyOf(req,1024);
          return json(res,202,await panel.controlCompanion(input.action));
        }
        if (action === 'update') {
          if (req.method !== 'POST') throw new HttpError(405,'安装需要 POST');
          if (!panel.updater) throw new HttpError(409,'请在桌面插件的手机网关中更新');
          if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw new HttpError(415,'需要 JSON');
          const input=await bodyOf(req,4096);
          return json(res,202,await panel.updater.start(input.version,req.socket.localPort));
        }
        if (action === 'release' || action === 'release/notice') {
          if (req.method !== 'GET') throw new HttpError(405, '版本检查需要 GET');
          if (action === 'release/notice') return json(res, 200, panel.releaseNotice());
          return json(res, 200, {...await panel.release({force:url.searchParams.get('force') === '1'}),canUpdate:!!panel.updater});
        }
        if (action === 'release/dismiss') {
          if (req.method !== 'POST') throw new HttpError(405, '略过提醒需要 POST');
          if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw new HttpError(415,'需要 JSON');
          const input = await bodyOf(req, 4096);
          return json(res, 200, panel.dismissRelease(input.version));
        }
        if (['status', 'reads'].includes(action) && req.method === 'GET') {
          return json(res, 200, action === 'status' ? await panel.status() : { marks: store.readWatermarks() });
        }
        if (!['pair', 'revoke', 'access', 'reads', 'admin-chat'].includes(action)) {
          throw new HttpError(action === 'status' ? 405 : 404, '设置页操作不可用');
        }
        if (req.method !== 'POST') throw new HttpError(405, '此操作需要 POST');
        const data = await bodyOf(req, action === 'reads' ? bodyDefault : 4096);
        if (action === 'admin-chat') {
          if (!network?.adminChat) throw new HttpError(409, '请先启用公网网关');
          return json(res, 200, network.adminChat.set(data.enabled, data.scope));
        }
        if (action === 'pair') return json(res, 200, await panel.pair());
        if (action === 'revoke') return json(res, 200, panel.revoke(data.id));
        if (action === 'access') return json(res, 200, store.setTier(data.id, data.tier));
        return json(res, 200, { marks: store.noteRead(data.marks || {}) });
      }
      if (path.startsWith('/m/') && ['GET', 'HEAD'].includes(req.method)) {
        if (!serveMobileAsset(req, res, notificationSession(path) ? 'index.html' : path.slice(3), shell)) throw new HttpError(404, '资源不存在');
        return;
      }
      if (path.startsWith(api) && !mobileOrigin(req,res,path,(req.socket.encrypted ? 'https://' : 'http://') + req.headers.host)) return;
      if (path === api + 'info' && ['GET', 'HEAD'].includes(req.method)) {
        json(res, 200, { protocol, publicKey: store.publicKey, hostId: store.hostId, epoch, ...(host.engine ? {engine: host.engine} : {}),
          ...(host.engine === 'codex' && host.actions?.has('session/queue') ? {capabilities:host.capabilities || {nativeQueue:true}} : {}),
          pairTtlMs: 5 * 60_000, clockSkewMs: freshMs, serverTime: Date.now(), pushKey: push ? push.publicKey() : null });
        return;
      }
      if (path === api + 'health' && ['GET', 'HEAD'].includes(req.method)) {
        json(res, 200, { service: 'dsh-mobile-replica', version, protocol }); return;
      }
      // 扩展页静态托管：/ext/<slug>/<file>。这里不走信封 —— 页面自己拿不到数据，
      // 数据只能通过 PWA 的桥（桥调用的是下面那些加密端点）。
      if (path.startsWith('/ext/')) {
        if (!extensions) throw new HttpError(501, '这个网关没有配置扩展托管');
        if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, '需要 GET 请求');
        const [, , slug, ...rest] = path.split('/');
        const file = await extensions.file(decodeURIComponent(slug || ''), rest.map(decodeURIComponent).join('/'));
        res.setHeader('Content-Type', file.type);
        res.setHeader('Content-Security-Policy',
          "default-src 'self' data: blob: 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' "+routeOrigins().join(' '));
        res.end(req.method === 'HEAD' ? undefined : readFileSync(file.path));
        return;
      }
      if (!path.startsWith(api)) throw new HttpError(404, '接口不存在');
      const action = path.slice(api.length);
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      const expected = getRoutes.has(action) ? 'GET' : postRoutes.has(action) ? 'POST' : null;
      if (!expected) throw new HttpError(404, '接口不存在');
      if (method !== expected) throw new HttpError(405, expected === 'GET' ? '需要 GET 请求' : '需要 POST 请求');
      await apiCall(action, req, res, expected);
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.end(); return; }
      if (['epoch-changed','clock-changed'].includes(error.code)) { json(res, 409, { code: error.code, error: error.message }); return; }
      if (!(error instanceof HttpError)) {
        // 默认只记错误码；REPLICA_VERBOSE=1 才打印宿主的完整拒绝理由。
        if (process.env.REPLICA_VERBOSE) console.warn('[replica] 宿主请求失败', error.code || error.name, error.message);
        else console.warn('[replica] 宿主请求失败', error.code || error.name);
      }
      const hostStatus = { 'session/not-found': 404, 'session/attachment-invalid': 400, 'session/model-unavailable': 400, 'gateway/bad-request': 400 }[error.code];
      const status = error instanceof HttpError || [400, 404, 501].includes(error.status) ? error.status : hostStatus || 502;
      json(res, status,
        { error: status !== 502 ? error.message : 'DSH 请求失败，请检查本机宿主及模型配置。',
          ...(error.code && error instanceof HttpError ? { code: error.code } : {}) });
    }
  }
  return { handle, close() { clearInterval(timer); for (const task of pushTimers.values()) clearTimeout(task); for (const s of live) s.abort.abort(); } };
}
