import { ownerOf } from './outbox.js';
import { decodeRecord, directoryOrigin, directoryPath, isBonjourRoute, isLanOrigin, publicLanRoute, readInvitation, quickSlug, trustedLanShell, validReader } from './computer-routes.js';
import { socketResponse } from './socket-stream.js';
import { associated, api, fingerprint, newIdentity, openBox, packBox, protocol, publicText, seal, trafficKeys } from './protocol.js';

/** Uint8Array → base64，8KB 一段喂 btoa，避免 apply 的实参上限。 */
function base64Of(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
async function check(response, requestOwner) {
  if (response.ok) return response;
  const error = await response.json().catch(() => ({}));
  const message = typeof error.error === 'string' ? error.error : error.error?.message;
  throw Object.assign(new Error(message || '网关暂时无法连接'), { status: response.status, requestOwner });
}
// P0 契约：读端点走 GET（信封在查询串），写端点走 POST。方法与路径一起绑进 AAD。
const methods = new Map([
  ['session/delivery', 'GET'], ['session/messages', 'GET'], ['events/stream', 'GET'], ['models', 'GET'],
  ['pair', 'POST'], ['sessions', 'POST'], ['session/new', 'POST'],
  ['session/send', 'POST'], ['session/stop', 'POST'],
  // P2：分片上传四步与会话附件、允许区内读文件（都是 POST，带路径与区间参数）
  ['upload/begin', 'POST'], ['upload/chunk', 'POST'], ['upload/finish', 'POST'], ['upload/abort', 'POST'],
  ['ext/list', 'POST'], ['ext/meta', 'POST'], ['ext/grant', 'POST'], ['ext/revoke', 'POST'],
  ['session/attachment', 'POST'], ['session/file', 'POST'], ['file/read', 'POST'], ['file/stat', 'POST'],
  ['file/delete', 'POST'],
  ['session/rename', 'POST'], ['session/search', 'POST'], ['session/fork', 'POST'],
  ['session/queue', 'POST'], ['session/archive', 'POST'], ['session/pin', 'POST'],
  ['session/select-model', 'POST'],
  // 审批：列表是读（GET），结论是写（POST）——写错动词会被网关按 405 挡回。
  ['approval/list', 'GET'], ['question/list', 'GET'], ['question/respond', 'POST'],
    ['push/key', 'GET'],
    ['push/subscribe', 'POST'],
    ['push/unsubscribe', 'POST'], ['approval/respond', 'POST'], ['workspace/list', 'GET'],
]);
export class MobileClient {
  get engine() { return this.info?.engine || this.device?.engine || 'dsh'; }
  constructor(origin = globalThis.location?.origin || '') {
    this.origin = origin;
    this.base = origin + api;
    this.routeHost = '';
    this.entries = [];
    this.preferred = '';
    this.clockOffset = 0;
    this.generation = 0;
  }
  forCurrentDevice() {
    const sender = new MobileClient(this.origin);
    // Freeze the verified transport and owner for a single outbox drain across account switches.
    for (const key of ['device','info','base','activeOrigin','routeHost','preferred','clockOffset','needsProbe'])
      sender[key] = this[key];
    sender.entries = [...this.entries];
    return sender;
  }
  loadRoutes(host) {
    if (this.routeHost === host) return;
    this.routeHost = host;
    this.generation++;
    this.entries = [];
    this.preferred = '';
    this.info = null;
    this.handshakeMs = null;
    try {
      const saved = JSON.parse(globalThis.window?.localStorage.getItem('replica-routes:'+host) || '{}');
      this.entries = this.validRoutes(saved.items);
      if (this.allowedRoute(saved.preferred)) this.preferred = saved.preferred;
    } catch {}
  }
  validRoutes(items) {
    return (Array.isArray(items) ? items : []).filter(e => {
      try { const u = new URL(e.origin); return u.protocol === 'https:' && u.origin === e.origin && typeof e.name === 'string'; }
      catch { return false; }
    }).slice(0,12).map(({name,origin}) => ({name,origin}));
  }
  allowedRoute(origin) { return origin === this.origin || this.entries.some(e => e.origin === origin); }
  saveRoutes() {
    try { globalThis.window?.localStorage.setItem('replica-routes:'+this.routeHost, JSON.stringify({items:this.entries,preferred:this.preferred})); } catch {}
  }
  async refreshRoutes() {
    const host = this.routeHost, device=this.device;
    const descriptor = await this.call('routes/list');
    if (host !== this.routeHost || this.device !== device || device?.host !== host) return;
    const previous = this.entries.find(row => row.origin === this.preferred);
    this.acceptDescriptor(descriptor);
    if (!this.allowedRoute(this.preferred)) {
      this.preferred = (previous && isLanOrigin(previous.origin) && this.entries.find(row =>
        row.name === previous.name && (isBonjourRoute(row.origin) || publicLanRoute(row.origin,this.device.discovery?.id)))?.origin) || '';
    }
    this.saveRoutes();
    return descriptor;
  }
  acceptDescriptor(value) {
    if (['readonly','approve','standard','full'].includes(value.tier)) this.device.tier=value.tier;
    if (Array.isArray(value.items)) this.entries=this.validRoutes(value.items);
    if (validReader(value.discovery)) this.device.discovery=value.discovery;
    if (typeof value.label==='string' && value.label.trim()) this.device.label=value.label.slice(0,80);
  }
  async selectRoute(preferred) {
    if (preferred && !this.allowedRoute(preferred)) throw new Error('线路未登记');
    await this.connect(this.device.host, preferred);
    this.preferred = preferred ? this.activeOrigin : '';
    this.saveRoutes();
  }
  async verifyRoute(origin, expected, signal) {
    const start = Date.now(), sent = performance.now();
    const res = await check(await fetch(origin + api + 'info',{cache:'no-store',credentials:'omit',redirect:'error',signal}));
    const info = await res.json();
    if (info.protocol !== protocol || await fingerprint(info.publicKey) !== expected)
      throw new Error('此网关与已配对的电脑身份不符');
    return {info,origin,handshakeMs:Math.round(performance.now()-sent),
      offset:Number.isSafeInteger(info.serverTime) ? Math.round(info.serverTime-(start+Date.now())/2) : 0};
  }
  useRoute(result) {
    this.info = result.info;
    this.base = result.origin + api;
    this.activeOrigin = result.origin;
    this.handshakeMs = result.handshakeMs;
    this.clockOffset = result.offset;
    this.needsProbe = false;
  }
  async preferLan() {
    if (this.preferred || this.probe || this.lanProbe || !this.device?.id || !this.info || isLanOrigin(this.activeOrigin)) return false;
    const candidates = [...new Set([this.origin,...this.entries.map(e=>e.origin)])].filter(isLanOrigin);
    if (!candidates.length) return false;
    const generation = this.generation, device = this.device, stop = new AbortController();
    this.lanProbe = stop;
    const timer = setTimeout(()=>stop.abort(),4000);
    try {
      const local = await Promise.any(candidates.map(o=>this.verifyRoute(o,device.host,stop.signal)));
      if (this.generation !== generation || this.device !== device || this.preferred || this.probe) return false;
      this.useRoute(local);
      return true;
    } catch { return false; }
    finally { clearTimeout(timer); stop.abort(); this.lanProbe = null; }
  }
  async connect(expected, choice, {signal:callerSignal, persist=true} = {}) {
    this.loadRoutes(expected);
    const preferred = choice ?? this.preferred;
    const candidates = preferred ? [preferred] : [...new Set([this.origin,...this.entries.map(e => e.origin)])];
    const pending = this.probe;
    if (pending?.host === expected) {
      if (pending.choice === preferred) {
        if (choice !== undefined) pending.explicit = true;
        return pending.promise;
      }
      // Resuming a stream or refreshing after a network change can overlap the route picker.
      // Finish the user's selection first. If it fails, reconnect on the saved route.
      if (choice === undefined && pending.explicit) return pending.promise.catch(error => {
        if (this.routeHost !== expected) throw error;
        return this.connect(expected);
      });
    }
    const generation = ++this.generation, stop = new AbortController();
    const signal = callerSignal ? AbortSignal.any([stop.signal,callerSignal]) : stop.signal;
    this.lanProbe?.abort();
    const timer = setTimeout(() => stop.abort(),6500);
    let graceTimer, refreshed;
    const verified = new Map();
    const checkOrigin = origin => {
      if (!verified.has(origin)) verified.set(origin,this.verifyRoute(origin,expected,signal));
      return verified.get(origin);
    };
    const reader = this.device?.host === expected && this.device.discovery;
    const directory = validReader(reader) && (!preferred || quickSlug(preferred) || isLanOrigin(preferred)) ? (async()=>{
      const response=await check(await fetch(directoryOrigin+directoryPath+reader.id,{cache:'no-store',credentials:'omit',redirect:'error',signal}));
      const fresh=this.validRoutes(await decodeRecord(reader,expected,await response.json()));
      if (generation!==this.generation) throw new Error('连接已变化');
      const local = origin => isBonjourRoute(origin) || publicLanRoute(origin,reader.id);
      const routes=fresh.filter(row=>quickSlug(row.origin) || local(row.origin) || this.allowedRoute(row.origin));
      const prior=this.entries.find(row=>row.origin===preferred);
      refreshed=[...this.entries.filter(row=>!quickSlug(row.origin) && !routes.some(next=>
        next.origin===row.origin || (isLanOrigin(row.origin) && local(next.origin) && next.name===row.name))),...routes];
      return (!preferred ? routes : routes.filter(row=>quickSlug(preferred) ? quickSlug(row.origin) :
        row.origin===preferred || (local(row.origin) && row.name===prior?.name))).map(row=>row.origin);
    })() : null;
    const race = accepts => {
      const attempts = candidates.filter(accepts).map(checkOrigin);
      if (directory) attempts.push(directory.then(origins=>Promise.any(origins.filter(accepts).map(checkOrigin))));
      return Promise.any(attempts);
    };
    let selected;
    if (preferred || (!directory && !candidates.some(isLanOrigin))) selected = race(()=>true);
    else {
      const lan = race(isLanOrigin);
      const publicRoute = race(origin=>!isLanOrigin(origin));
      // Probe in parallel. Give Bonjour and local TLS a head start on selection;
      // on cellular an immediate LAN failure releases a healthy public route.
      const grace = Promise.race([lan.catch(()=>{}),new Promise(resolve=>{graceTimer=setTimeout(resolve,1800);})]);
      selected = Promise.any([lan,publicRoute.then(async result=>{await grace;return result;})]);
    }
    const promise = selected.then(result=>{
      if (generation !== this.generation) throw new DOMException('连接已变化','AbortError');
      if (refreshed) this.entries = refreshed;
      if (preferred && result.origin !== preferred) this.preferred=result.origin;
      if (persist && (refreshed || (preferred && result.origin!==preferred))) this.saveRoutes();
      this.useRoute(result);
    },error=>{
      const flatten = e=>e?.errors ? e.errors.flatMap(flatten) : [e];
      const errors = flatten(error);
      throw errors.find(e=>!e?.message?.includes('身份不符')) || errors[0] || new Error('电脑暂未发布所选线路');
    }).finally(()=>{ clearTimeout(timer);clearTimeout(graceTimer);stop.abort();if(this.probe?.promise===promise)this.probe=null; });
    this.probe = {host:expected,choice:preferred,explicit:choice !== undefined,promise};
    return promise;
  }
  // 设备名：手机上看到的「移动浏览器」对 Mac 侧没用，改成能分辨机型的名字。
  static deviceName(userAgent = globalThis.navigator?.userAgent || '') {
    const model = /iPhone/.test(userAgent) ? 'iPhone'
      : /iPad/.test(userAgent) ? 'iPad'
      : /Android/.test(userAgent) ? (/;\s*([^;)]+)\s+Build\//.exec(userAgent)?.[1]?.trim() || 'Android')
      : /Macintosh/.test(userAgent) ? 'Mac 上的浏览器'
      : '浏览器';
    const browser = /EdgiOS|Edg\//.test(userAgent) ? 'Edge'
      : /CriOS|Chrome\//.test(userAgent) ? 'Chrome'
      : /FxiOS|Firefox\//.test(userAgent) ? 'Firefox'
      : /Safari/.test(userAgent) ? 'Safari'
      : '';
    return browser ? model + ' · ' + browser : model;
  }

  async pair(code, expectedHost) {
    const {host,secret,origin}=await readInvitation(code);
    if (expectedHost && host !== expectedHost)
      throw new Error('这个配对码属于另一台网关。请使用当前所选服务的配对码。');
    this.loadRoutes(host);
    if (origin) this.entries=[{name:'公网 · 自动隧道',origin},...this.entries.filter(e=>e.origin!==origin)];
    else if (!this.allowedRoute(directoryOrigin) && await trustedLanShell(this.origin))
      this.entries.push({name:'公网 · Cloudflare',origin:directoryOrigin});
    await this.connect(host,origin || '');
    const identity = await newIdentity();
    const pub = await publicText(identity.publicKey);
    const keys = await trafficKeys(identity.privateKey, this.info.publicKey, this.info.publicKey, pub);
    this.device = { host, keys };
    const paired = await this.call('pair',
      { secret, name: MobileClient.deviceName() + (globalThis.screen ? ' · ' + Math.round(globalThis.screen.width) + '×' + Math.round(globalThis.screen.height) : '') },
      { publicKey: pub });
    this.device.id = paired.device;
    if (this.info.engine === 'codex') this.device.engine = 'codex';
    this.acceptDescriptor(paired);
    this.saveRoutes();
    if (paired.admission) this.admission=paired.admission;
    return this.device;
  }
  async resume(device) {
    this.device = device;
    await this.connect(device.host);
  }
  async request(action, data, options = {}) {
    const method = options.method || methods.get(action) || 'POST';
    const id = crypto.randomUUID();
    const device = this.device;
    if (this.needsProbe && device?.host) await this.connect(device.host);
    if (device !== this.device && (!ownerOf(device) || ownerOf(device) !== ownerOf(this.device))) throw new Error('配对设备已变化');
    const epoch = this.info.epoch;
    const base = this.base;
    const box = await seal(device.keys.up, associated(epoch, method, action, id, 'request'), { ...data, time: Date.now() + this.clockOffset });
    if (device !== this.device && (!ownerOf(device) || ownerOf(device) !== ownerOf(this.device)))
      throw new Error('配对设备已变化，请重新操作');
    let url = base + action;
    if (method === 'GET') {
      const query = new URLSearchParams({ id, epoch, device: device.id, box: packBox(box) });
      if (options.publicKey) query.set('publicKey', options.publicKey);
      url += '?' + query;
    }
    const transport=action==='events/stream' && quickSlug(this.activeOrigin)
      ? (url,options)=>socketResponse(url,options.signal) : fetch;
    const response = await transport(url, {
      method, cache: 'no-store', credentials:'omit', redirect:'error',
      headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
      signal: options.signal || AbortSignal.timeout(30_000),
      body: method === 'GET' ? undefined : JSON.stringify({ id, epoch, device: device.id, publicKey: options.publicKey, box }),
    }).catch(error => {
      if (!options.signal?.aborted && device === this.device && base === this.base) this.needsProbe = true;
      throw error;
    });
    if (response.status >= 502 && device === this.device && base === this.base) this.needsProbe = true;
    if (response.status === 409 && !options.reconnected &&
        ['epoch-changed','clock-changed'].includes((await response.clone().json().catch(() => ({}))).code)) {
      if (device !== this.device && (!ownerOf(device) || ownerOf(device) !== ownerOf(this.device))) throw new Error('配对设备已变化，请重新操作');
      await this.connect(device.host);
      if (device !== this.device && (!ownerOf(device) || ownerOf(device) !== ownerOf(this.device))) throw new Error('配对设备已变化，请重新操作');
      return this.request(action, data, { ...options, reconnected: true });
    }
    await check(response, ownerOf(device));
    return { response, decode: (value, n) => openBox(device.keys.down, associated(epoch, method, action, id, n), value) };
  }
  async call(action, data = {}, options = {}) {
    const device = this.device;
    const { response, decode } = await this.request(action, data, options);
    const result = await decode(await response.json(), 0);
    if ((action === 'device/restrict' || action === 'device/access') && result.tier && this.device === device)
      this.device.tier = result.tier;
    return result;
  }
  // P1 会话管理：都用同一套信封，这里只把参数名对齐。
  rename(session, title) { return this.call('session/rename', { session, title }); }
  search(query) { return this.call('session/search', { query }); }
  fork(session, atSeq, turnId) { return this.call('session/fork', { session, atSeq, turnId }); }
  queue(session, itemId, action) { return this.call('session/queue', { session, itemId, action }); }
  archive(session, archived = true) { return this.call('session/archive', { session, archived }); }
  pin(session, pinned = true) { return this.call('session/pin', { session, pinned }); }
  models(session,cwd) { return this.call('models', session ? {session} : cwd ? {cwd} : {}); }
  selectModel(session, selection) { return this.call('session/select-model', { session, ...selection }); }
  /** 分片上传：按 begin 给的起步片长切，逐片发 base64；同一片重发是允许的。 */
  async upload(name, bytes, options = {}) {
    const owner = ownerOf(this.device);
    const sameDevice = () => owner && owner === ownerOf(this.device);
    const checkDevice = () => { if (!sameDevice()) throw new Error('配对设备已变化，上传已停止'); };
    checkDevice();
    const begin = await this.call('upload/begin', { name, workspace: options.workspace, ...(options.destPath ? { destPath: options.destPath } : {}) });
    try {
      const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const size = begin.chunkSize || 256 * 1024;
      for (let offset = 0, index = 0; offset < buffer.length; offset += size, index += 1) {
        const data = base64Of(buffer.subarray(offset, offset + size));
        checkDevice();
        await this.call('upload/chunk', { uploadId: begin.uploadId, index, data });
      }
      checkDevice();
      return await this.call('upload/finish', { uploadId: begin.uploadId });
    } catch (error) {
      if (sameDevice()) await this.call('upload/abort', { uploadId: begin.uploadId }).catch(() => {});
      throw error;
    }
  }
  /** 区间读取：一次最多 1MB，返回 { bytes, offset, total, eof, data(base64), sha256 }。 */
  readFile(path, options = {}) {
    return this.call('file/read', { path, workspace: options.workspace, ...(options.session ? { session: options.session } : {}),
      ...(options.offset ? { offset: options.offset } : {}), ...(options.length ? { length: options.length } : {}) });
  }
  // P3：扩展管理面（页面托管走 /ext/ 静态路由，不经过信封）。
  extensions() { return this.call('ext/list'); }
  extMeta(slug) { return this.call('ext/meta', { slug }); }
  grant(slug, capabilities) { return this.call('ext/grant', { slug, capabilities }); }
  revoke(slug) { return this.call('ext/revoke', { slug }); }

  /** 宿主登记过的工作区（在哪个项目里新建对话）。 */
  workspaces() { return this.call('workspace/list'); }
  /** 新建会话：带 cwd 就在那个项目里建，不带就用默认工作区。 */
  newSession(cwd, requestId, modes) {
    return this.call('session/new', { ...(cwd ? {cwd} : {}), ...(requestId ? {requestId} : {}),
      ...(modes?.agentPreset ? {agentPreset:modes.agentPreset} : {}),
      ...(modes?.permissionPreset ? {permissionPreset:modes.permissionPreset, confirmedPermission:modes.confirmedPermission === true} : {}) });
  }
  delivery(session, messageId) { return this.call('session/delivery', { session, messageId }); }

  /** 待裁决的审批（手机在看时由手机作答）。 */
  pushKey() { return this.call('push/key', {}); }
  pushSubscribe(subscription) { return this.call('push/subscribe', subscription); }
  pushUnsubscribe(endpoint) { return this.call('push/unsubscribe', { endpoint }); }

  questions(session) { return this.call('question/list', { session }); }
  answer(session, id, answers) { return this.call('question/respond', { session, id, answers }); }
  approvals(session) { return this.call('approval/list', { session }); }
  respond(id, outcome, session) { return this.call('approval/respond', { id, outcome, session }); }
  /** 列工作区一层目录（@ 引用用）。 */
  listDir(path = '.', workspace) { return this.call('file/list', { path, workspace }); }
  statFile(path, options = {}) {
    return this.call('file/stat', { path, workspace: options.workspace, ...(options.session ? { session: options.session } : {}) });
  }
  async *events(session, signal, parent) {
    const connection = new AbortController(), device = this.device;
    const cancel = () => connection.abort();
    if (signal?.aborted) return;
    signal?.addEventListener('abort',cancel,{once:true});
    let timer, reader, base;
    const arm = ms => {
      clearTimeout(timer);
      timer = setTimeout(() => connection.abort(),ms);
    };
    try {
      arm(12000);
      const {response,decode} = await this.request('events/stream',{session,...(parent ? {parent} : {})},{signal:connection.signal});
      base = this.base;
      reader = response.body.getReader();
      const utf8 = new TextDecoder();
      let buffer = '', index = 0;
      while (true) {
        // The Mac emits a heartbeat every 15 seconds, including on an idle session.
        arm(45000);
        const {done,value} = await reader.read();
        if (done) break;
        buffer += utf8.decode(value,{stream:true});
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const message = buffer.slice(0,end);
          buffer = buffer.slice(end+2);
          if (message.startsWith('data: ')) yield await decode(JSON.parse(message.slice(6)),index++);
        }
      }
    } catch (error) {
      if (!signal?.aborted && device === this.device && (!base || base === this.base)) this.needsProbe = true;
      throw error;
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort',cancel);
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
  }
  async messages(session, { limit = 40, beforeSeq, throughSeq, signal, parent } = {}) {
    return this.call('session/messages', { session, limit, beforeSeq, throughSeq, ...(parent ? {parent} : {}) }, { signal });
  }
  async send(session, text, messageId, images = [], modelSelection, mode = 'queue', queueDraft, skills,expectedTurn) {
    // images: [{ mediaType, data(base64) }] —— 宿主把图片当 content 块收，不是附件接口。
    // modelSelection: { provider, model, reasoningEffort? } —— 手机换模型后随消息落库。
    return this.call('session/send', {
      session, text, messageId, mode,
      ...(queueDraft ? {queueDraft} : {}), ...(skills?.length ? {skills} : {}), ...(expectedTurn ? {expectedTurn} : {}),
      ...(images.length ? { images } : {}),
      ...(modelSelection?.provider && modelSelection?.model ? { modelSelection } : {}),
    });
  }
  /** 附件字节（历史里的图片）：返回 base64，由调用方拼成 object URL。 */
  attachment(attachmentId) { return this.call('attachment/get', { attachmentId }); }
  async stop(session) {
    return this.call('session/stop', { session });
  }
}
