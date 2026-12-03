import { MobileClient } from './client.js';
import { adminChatDevice, chatActions, chatOrigin } from './admin-chat-policy.js';
import { directoryPath, tokenPattern } from './computer-routes.js';
import { newIdentity, publicText, trafficKeys } from './protocol.js';

// A tab-local identity. It never enters the phone pairing store or offline outbox.
export class AdminChatClient extends MobileClient {
  constructor(registration, host, origin = location.origin) {
    super(origin);
    if (!tokenPattern.test(registration || '') || !tokenPattern.test(host || '')) throw new Error('服务链接无效，请从管理后台重新选择。');
    this.registration = registration;
    this.device = {id:adminChatDevice, host};
  }
  async open() {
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
      signal:AbortSignal.timeout(10000),
    });
    const access = await response.json();
    if (!response.ok) throw Object.assign(new Error(access.error || (response.status === 401
      ? '请用管理员的 GitHub 账号重新登录。' : '暂时无法连接这台网关。')), {status:response.status});
    if (host !== access.host || !chatOrigin(access.origin)) throw new Error('网关登记与当前电脑不符');
    this.useRoute(await this.verifyRoute(access.origin, host, AbortSignal.timeout(8000)));
    if (!Number.isSafeInteger(access.validForMs) || access.validForMs <= 0) throw new Error('临时授权无效，请重新连接。');
    this.access = {grant:access.grant, deadline:started + Math.min(access.validForMs, 300_000)};
  }
  async request(action, data, options = {}) {
    if (!chatActions.has(action)) throw new Error('后台聊天仅允许查看和收发会话');
    if (!this.access || this.needsProbe || this.access.deadline <= performance.now() + 35_000) await this.connect();
    return super.request(action, {...data, adminGrant:this.access.grant}, {...options, publicKey:this.publicKey});
  }
}
