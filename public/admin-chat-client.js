import { MobileClient } from './client.js';
import { adminChatDevice, adminScope, permitsAdminAction, chatOrigin } from './admin-chat-policy.js';
import { directoryPath, tokenPattern } from './computer-routes.js';
import { newIdentity, publicText, trafficKeys } from './protocol.js';

// A tab-local identity. It never enters the phone pairing store or offline outbox.
export class AdminChatClient extends MobileClient {
  constructor(registration, host, origin = location.origin) {
    super(origin);
    this.registration = registration;
    this.device = {id:adminChatDevice, host};
    this.routeHost = host;
    this.life = new AbortController();
    this.scope = 'chat';
  }
  async open() {
    if (!tokenPattern.test(this.registration || '') || !tokenPattern.test(this.device?.host || ''))
      throw new Error('服务链接无效，请从管理后台重新选择。');
    const identity = await newIdentity();
    this.publicKey = await publicText(identity.publicKey);
    await this.connect();
    this.device.keys = await trafficKeys(identity.privateKey, this.info.publicKey, this.info.publicKey, this.publicKey);
  }
  async connect() {
    if (this.renewing) return this.renewing;
    this.renewing = this.renew().finally(() => { this.renewing = null; });
    return this.renewing;
  }
  async renew() {
    const {host} = this.device, started = performance.now();
    const response = await fetch(this.origin + directoryPath + 'admin/' + this.registration + '/chat', {
      method:'POST', cache:'no-store', redirect:'error', credentials:'same-origin',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({host, publicKey:this.publicKey}),
      signal:AbortSignal.any([this.life.signal,AbortSignal.timeout(10000)]),
    });
    if (!response.ok) {
      const fault = await response.json().catch(() => null);
      throw Object.assign(new Error(fault?.error || (response.status === 401
        ? '请用管理员的 GitHub 账号重新登录。' : '暂时无法连接这台网关。')), {status:response.status, code:fault?.code});
    }
    const access = await response.json();
    if (host !== access.host || !chatOrigin(access.origin)) throw new Error('网关登记与当前电脑不符');
    const verify = origin => this.verifyRoute(origin, host, AbortSignal.any([this.life.signal,AbortSignal.timeout(8000)]));
    const selected = this.preferred || (this.activeOrigin !== this.publicOrigin && this.activeOrigin);
    const route = selected && this.allowedRoute(selected) ? await verify(selected).catch(() => verify(access.origin)) : await verify(access.origin);
    this.publicOrigin = access.origin;
    this.life.signal.throwIfAborted();
    if (!Number.isSafeInteger(access.validForMs) || access.validForMs <= 0) throw new Error('临时授权无效，请重新连接。');
    const scope = adminScope(access.scope), changed = this.access && scope !== this.scope;
    this.useRoute(route);
    this.scope = scope;
    this.device.tier = scope === 'workspace' ? 'full' : 'chat';
    this.access = {grant:access.grant, deadline:started + Math.min(access.validForMs, 300_000)};
    if (changed) this.onScopeChange?.();
  }
  forCurrentDevice() { return this; } // the target is fixed for this document
  saveRoutes() {} // this tab's gateway and route choice are intentionally transient
  async selectRoute(origin) {
    if (origin && !this.allowedRoute(origin)) throw new Error('线路未登记');
    if (origin) {
      this.useRoute(await this.verifyRoute(origin, this.device.host, AbortSignal.any([this.life.signal,AbortSignal.timeout(8000)])));
      this.preferred = origin;
    } else {
      this.preferred = '';
      await this.connect();
      await this.preferLan();
    }
  }
  close() {
    this.life.abort(); this.access = this.info = this.device = null;
  }
  allows(action) { return permitsAdminAction(this.scope, action); }
  async call(action, data, options) {
    if (action !== 'sessions' || this.scope === 'workspace') return super.call(action, data, options);
    const result = await super.call(action, {...data, workspaceNavigation:true}, options);
    this.navigation = result.navigation;
    return result;
  }
  workspaces() { return this.scope === 'workspace' ? super.workspaces() : Promise.resolve(this.navigation || {items:[]}); }
  async request(action, data, options = {}) {
    this.life.signal.throwIfAborted();
    if (!this.allows(action)) throw new Error('此操作需要在这台电脑的手机网关开启「完整工作台」');
    if (!this.access || this.needsProbe || this.access.deadline <= performance.now() + 35_000) await this.connect();
    if (!this.allows(action)) throw new Error('后台工作台权限已变化');
    const signal = AbortSignal.any([this.life.signal,options.signal || AbortSignal.timeout(30000)]);
    return super.request(action, {...data, adminGrant:this.access.grant}, {...options, signal, publicKey:this.publicKey});
  }
}
