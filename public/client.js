import { ownerOf } from './outbox.js';
import { associated, api, fingerprint, newIdentity, openBox, packBox, protocol, publicText, seal, trafficKeys } from './protocol.js';

/** Uint8Array → base64，8KB 一段喂 btoa，避免 apply 的实参上限。 */
function base64Of(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
async function check(response) {
  if (response.ok) return response;
  const error = await response.json().catch(() => ({}));
  const message = typeof error.error === 'string' ? error.error : error.error?.message;
  throw Object.assign(new Error(message || '网关暂时无法连接'), { status: response.status });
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
  constructor(origin = '') { this.base = origin + api; }
  async connect(expected) {
    const res = await check(await fetch(this.base + 'info', { cache: 'no-store', signal: AbortSignal.timeout(10_000) }));
    const info = await res.json();
    if (info.protocol !== protocol || await fingerprint(info.publicKey) !== expected) throw new Error('此网关与配对的 Mac 身份不符');
    this.info = info;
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

  async pair(code) {
    const [host, secret, extra] = code.trim().split('.');
    if (extra !== undefined || !/^[\w-]{43}$/.test(host || '') || !/^[\w-]{43}$/.test(secret || '')) throw new Error('请粘贴 Mac 上生成的完整配对码');
    await this.connect(host);
    const identity = await newIdentity();
    const pub = await publicText(identity.publicKey);
    const keys = await trafficKeys(identity.privateKey, this.info.publicKey, this.info.publicKey, pub);
    this.device = { host, keys };
    const paired = await this.call('pair',
      { secret, name: MobileClient.deviceName() + (globalThis.screen ? ' · ' + Math.round(globalThis.screen.width) + '×' + Math.round(globalThis.screen.height) : '') },
      { publicKey: pub });
    this.device.id = paired.device;
    return this.device;
  }
  async resume(device) {
    this.device = device;
    await this.connect(device.host);
  }
  async request(action, data, options = {}) {
    const method = options.method || methods.get(action) || 'POST';
    const id = crypto.randomUUID();
    const epoch = this.info.epoch;
    const device = this.device;
    const box = await seal(device.keys.up, associated(epoch, method, action, id, 'request'), { ...data, time: Date.now() });
    if (device !== this.device && (!ownerOf(device) || ownerOf(device) !== ownerOf(this.device)))
      throw new Error('配对设备已变化，请重新操作');
    let url = this.base + action;
    if (method === 'GET') {
      const query = new URLSearchParams({ id, epoch, device: device.id, box: packBox(box) });
      if (options.publicKey) query.set('publicKey', options.publicKey);
      url += '?' + query;
    }
    const response = await fetch(url, {
      method, cache: 'no-store',
      headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
      signal: options.signal || AbortSignal.timeout(30_000),
      body: method === 'GET' ? undefined : JSON.stringify({ id, epoch, device: device.id, publicKey: options.publicKey, box }),
    });
    if (response.status === 409 && !options.reconnected && action !== 'pair' &&
        (await response.clone().json().catch(() => ({}))).code === 'epoch-changed') {
      if (ownerOf(device) !== ownerOf(this.device)) throw new Error('配对设备已变化，请重新操作');
      await this.connect(device.host);
      if (ownerOf(device) !== ownerOf(this.device)) throw new Error('配对设备已变化，请重新操作');
      return this.request(action, data, { ...options, reconnected: true });
    }
    await check(response);
    return { response, decode: (value, n) => openBox(device.keys.down, associated(epoch, method, action, id, n), value) };
  }
  async call(action, data = {}, options = {}) {
    const { response, decode } = await this.request(action, data, options);
    return decode(await response.json(), 0);
  }
  // P1 会话管理：都用同一套信封，这里只把参数名对齐。
  rename(session, title) { return this.call('session/rename', { session, title }); }
  search(query) { return this.call('session/search', { query }); }
  fork(session, atSeq) { return this.call('session/fork', { session, ...(atSeq === undefined ? {} : { atSeq }) }); }
  queue(session, itemId, action) { return this.call('session/queue', { session, itemId, action }); }
  archive(session, archived = true) { return this.call('session/archive', { session, archived }); }
  pin(session, pinned = true) { return this.call('session/pin', { session, pinned }); }
  models(session) { return this.call('models', session ? { session } : {}); }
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
  async *events(session, signal) {
    const { response, decode } = await this.request('events/stream', { session }, { signal });
    const reader = response.body.getReader();
    const utf8 = new TextDecoder();
    let buffer = '', index = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += utf8.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (message.startsWith('data: ')) yield await decode(JSON.parse(message.slice(6)), index++);
        }
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  async messages(session, { limit = 40, beforeSeq, throughSeq, signal } = {}) {
    return this.call('session/messages', { session, limit, beforeSeq, throughSeq }, { signal });
  }
  async send(session, text, messageId, images = [], modelSelection, mode = 'queue') {
    // images: [{ mediaType, data(base64) }] —— 宿主把图片当 content 块收，不是附件接口。
    // modelSelection: { provider, model, reasoningEffort? } —— 手机换模型后随消息落库。
    return this.call('session/send', {
      session, text, messageId, mode,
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
