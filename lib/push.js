import { createCipheriv, createECDH, createSign, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { HttpError } from './store.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

// 把 DER 的 ECDSA 签名摊成 JWT 要的 r||s（各 32 字节）。
function derToRaw(der) {
  let offset = 2;
  if (der[1] & 0x80) offset = 2 + (der[1] & 0x7f);
  const read = start => {
    const length = der[start + 1];
    const body = der.subarray(start + 2, start + 2 + length);
    const out = Buffer.alloc(32);
    if (body.length > 32) body.copy(out, 0, body.length - 32);
    else body.copy(out, 32 - body.length);
    return { value: out, next: start + 2 + length };
  };
  const r = read(offset);
  const s = read(r.next);
  return Buffer.concat([r.value, s.value]);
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

export function createPush({ stateRoot, subject = 'mailto:mobile@dsh.local', logger = console, eligible = () => true } = {}) {
  const dir = join(stateRoot, 'push');
  const keyFile = join(dir, 'vapid.json');
  const subFile = join(dir, 'subscriptions.json');
  mkdirSync(dir, { recursive: true });

  if (!existsSync(keyFile)) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = privateKey.export({ format: 'jwk' });
    writeFileSync(keyFile, JSON.stringify({ privateJwk: jwk }, null, 2));
  }
  const vapid = JSON.parse(readFileSync(keyFile, 'utf8'));
  const privateKey = createPrivateKey({ key: vapid.privateJwk, format: 'jwk' });
  const publicKey = createPublicKey(privateKey);
  const publicB64 = b64u(publicPoint(publicKey));

  const readSubs = () => {
    try { return JSON.parse(readFileSync(subFile, 'utf8')); } catch { return []; }
  };
  const usable = () => readSubs().filter(s => isPushEndpoint(s.endpoint) && eligible(s.device));
  const writeSubs = list => writeFileSync(subFile, JSON.stringify(list, null, 2));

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
    const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = b64u(Buffer.from(JSON.stringify({
      aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject,
    })));
    const signer = createSign('SHA256');
    signer.update(`${header}.${claims}`);
    const signature = derToRaw(signer.sign(privateKey));
    return `vapid t=${header}.${claims}.${b64u(signature)}, k=${publicB64}`;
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
    if (!response.ok) throw new Error(`推送服务回了 ${response.status}`);
    return { gone: false, status: response.status };
  }

  return {
    publicKey: () => publicB64,
    count: device => usable().filter(item => !device || item.device === device).length,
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
      list.push({ device: entry.device, endpoint: entry.endpoint, keys: { p256dh: entry.keys.p256dh, auth: entry.keys.auth }, at: Date.now(), agent: String(entry.agent || '').slice(0, 120) });
      writeSubs(list);
      return { count: list.length };
    },
    unsubscribe(endpoint, device) {
      const list = readSubs().filter(item => item.endpoint !== endpoint || (device && item.device && item.device !== device));
      writeSubs(list);
      return { count: list.length };
    },
    // 失效订阅（404/410）顺手清掉，不然每次都以失败收场。
    async notify({ title = 'DSH Mobile', body = '', sessionId = '', tag = 'dsh-reply' }, device) {
      const payload = JSON.stringify({ title, body: String(body).slice(0, 300), sessionId, tag });
      const list = usable().filter(item => !device || item.device === device);
      const dead = [];
      let sent = 0;
      for (const subscription of list) {
        try {
          const result = await deliver(subscription, payload);
          if (result.gone) dead.push(subscription);
          else sent += 1;
        } catch (error) {
          logger.warn?.(`推送失败：${error.message}`);
        }
      }
      if (dead.length) writeSubs(readSubs().filter(item => !dead.some(d => d.endpoint === item.endpoint && d.at === item.at)));
      return { sent, dead: dead.length, total: list.length };
    },
  };
}
