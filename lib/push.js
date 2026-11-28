import { createCipheriv, createECDH, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { HttpError, readStoredJson, saveStoredJson } from './store.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// 网页推送（Web Push，RFC 8030/8291）最小实现。
// 不引第三方包：iOS 16.4+ 的 PWA 只认标准的那一套 —— VAPID 的 ES256 JWT + aes128gcm 载荷。
// 私钥在 stateRoot/push/vapid.json，订阅在 stateRoot/push/subscriptions.json。

const RECORD_SIZE = 4096;
const TTL = 3600;
const b64u = buffer => Buffer.from(buffer).toString('base64url');
const unb64u = text => Buffer.from(String(text), 'base64url');

function hkdf(salt, ikm, info, length) {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, length));
}

function publicPoint(key) {
  const jwk = key.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]);
}

export function isPushEndpoint(value) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash &&
    (url.hostname === 'fcm.googleapis.com' ||
     ['push.apple.com','push.services.mozilla.com','notify.windows.com'].some(domain =>
       url.hostname === domain || url.hostname.endsWith('.' + domain)));
}

export function createPush({ stateRoot, subject = process.env.REPLICA_PUSH_CONTACT || 'https://github.com/Suntset9', logger = console, eligible = () => true } = {}) {
  const dir = join(stateRoot, 'push');
  const keyFile = join(dir, 'vapid.json');
  const subFile = join(dir, 'subscriptions.json');
  const testDir = join(dir, 'test-results');
  mkdirSync(testDir, { recursive: true, mode: 0o700 });

  if (!existsSync(keyFile)) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = privateKey.export({ format: 'jwk' });
    try { saveStoredJson(keyFile, { privateJwk: jwk }, true); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const vapid = JSON.parse(readFileSync(keyFile, 'utf8'));
  const privateKey = createPrivateKey({ key: vapid.privateJwk, format: 'jwk' });
  const publicKey = createPublicKey(privateKey);
  const publicB64 = b64u(publicPoint(publicKey));

  const readSubs = () => {
    try { return JSON.parse(readFileSync(subFile, 'utf8')); } catch { return []; }
  };
  const usable = () => readSubs().filter(s => isPushEndpoint(s.endpoint) && eligible(s.device));
  const writeSubs = list => saveStoredJson(subFile, list);
  const matching = (device, endpoint) => usable().filter(s => (!device || s.device === device) && (!endpoint || s.endpoint === endpoint));
  const digest = value => createHash('sha256').update(value).digest('hex');
  const testFile = device => join(testDir, digest(device) + '.json');
  const tokens = new Map();

  // 载荷加密：aes128gcm，密钥从 ECDH(临时私钥, 浏览器公钥) + auth 秘密派生。
  function encrypt(subscription, payload) {
    const uaPublic = unb64u(subscription.keys.p256dh);
    const authSecret = unb64u(subscription.keys.auth);
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const asPublic = ecdh.getPublicKey();
    const shared = ecdh.computeSecret(uaPublic);
    const salt = randomBytes(16);
    const ikm = hkdf(authSecret, shared, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
    const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
    const cipher = createCipheriv('aes-128-gcm', cek, nonce);
    const body = Buffer.concat([Buffer.from(payload, 'utf8'), Buffer.from([2])]);
    const sealed = Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]);
    const header = Buffer.alloc(16 + 4 + 1);
    salt.copy(header, 0);
    header.writeUInt32BE(RECORD_SIZE, 16);
    header.writeUInt8(asPublic.length, 20);
    return Buffer.concat([header, asPublic, sealed]);
  }

  function authorization(endpoint) {
    const aud = new URL(endpoint).origin;
    const now = Math.floor(Date.now() / 1000);
    const cached = tokens.get(aud);
    if (cached && cached.expires - now > 3600) return cached.value;
    const expires = now + 12 * 3600;
    const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = b64u(Buffer.from(JSON.stringify({
      aud, exp: expires, sub: subject,
    })));
    const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    const value = `vapid t=${header}.${claims}.${b64u(signature)}, k=${publicB64}`;
    tokens.set(aud, { value, expires });
    return value;
  }

  async function deliver(subscription, payload) {
    const response = await fetch(subscription.endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: authorization(subscription.endpoint),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(TTL),
        Urgency: 'normal',
      },
      body: encrypt(subscription, payload),
    });
    if (response.status === 404 || response.status === 410) return { gone: true, status: response.status };
    if (!response.ok) {
      const info = await response.json().catch(() => null);
      const reason = typeof info?.reason === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(info.reason) ? info.reason : '';
      const error = new HttpError(response.status, `推送服务返回 ${response.status} ${reason}`.trim());
      error.reason = reason;
      throw error;
    }
    return { gone: false, status: response.status };
  }

  return {
    publicKey: () => publicB64,
    count: (device, endpoint) => matching(device, endpoint).length,
    navigationOrigin: (device, endpoint) => endpoint && matching(device, endpoint)[0]?.appOrigin,
    lastTest(device, endpoint) {
      const saved = readStoredJson(testFile(device));
      if (!saved || (endpoint && (typeof endpoint !== 'string' || (saved.target && saved.target !== digest(endpoint))))) return null;
      const { target, ...result } = saved;
      return result;
    },
    recordTest(device, result, endpoint) {
      saveStoredJson(testFile(device), { ...result, target: endpoint ? digest(endpoint) : undefined });
    },
    subscribe(entry) {
      if (!entry?.endpoint || !entry.keys?.p256dh || !entry.keys?.auth) {
        throw Object.assign(new Error('订阅信息不完整'), { status: 400, code: 'bad-request' });
      }
      if (!isPushEndpoint(entry.endpoint)) throw new HttpError(400, '需要浏览器推送服务的 https 地址');
      const list = usable();
      if (list.some(item => item.endpoint === entry.endpoint && item.device !== entry.device))
        throw new HttpError(409, '这个推送地址已由另一台设备登记');
      const previous = list.findIndex(item => item.endpoint === entry.endpoint);
      if (previous >= 0) list.splice(previous, 1);
      if (list.filter(item => item.device === entry.device).length >= 4)
        throw new HttpError(429, '每台设备最多登记四个推送订阅');
      let appOrigin;
      try {
        const url = new URL(entry.appOrigin);
        if (url.protocol === 'https:' && url.origin === entry.appOrigin) appOrigin = url.origin;
      } catch { /* Older clients only register their push endpoint. */ }
      list.push({ device: entry.device, endpoint: entry.endpoint, keys: { p256dh: entry.keys.p256dh, auth: entry.keys.auth },
        appOrigin, at: Date.now(), agent: String(entry.agent || '').slice(0, 120) });
      writeSubs(list);
      return { count: list.length };
    },
    unsubscribe(endpoint, device) {
      const list = readSubs().filter(item => item.endpoint !== endpoint || (device && item.device && item.device !== device));
      writeSubs(list);
      return { count: list.length };
    },
    // 失效订阅（404/410）顺手清掉，不然每次都以失败收场。
    async notify({ title = 'DSH Mobile', body = '', sessionId = '', tag = 'dsh-reply' }, device, endpoint, report) {
      const message = { title, body: String(body).slice(0, 300), sessionId, tag };
      const list = matching(device, endpoint);
      const dead = [];
      let sent = 0;
      for (const subscription of list) {
        try {
          let payload = message;
          if (subscription.appOrigin && /^session-[\w-]{1,100}$/.test(sessionId)) {
            const target = new URL('/m/open/' + sessionId, subscription.appOrigin);
            target.hash = 'session=' + sessionId;
            payload = { ...message, web_push:8030, mutable:true, notification:{
              title, body:message.body, tag:'dsh:' + sessionId + ':' + tag, data:{sessionId}, navigate:target.href,
            } };
          }
          const result = await deliver(subscription, JSON.stringify(payload));
          report?.({ status: result.status });
          if (result.gone) dead.push(subscription);
          else sent += 1;
        } catch (error) {
          report?.({ status: error.status || 0, reason: error.reason || '' });
          logger.warn?.(`推送失败：${error.status || '连接错误'} ${error.reason || ''}`.trim());
        }
      }
      if (dead.length) writeSubs(readSubs().filter(item => !dead.some(d => d.endpoint === item.endpoint && d.at === item.at)));
      return { sent, dead: dead.length, total: list.length };
    },
  };
}
