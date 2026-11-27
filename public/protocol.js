// Same byte representation in WebKit and in the DSH host. All lengths are in bytes.
const utf8 = new TextEncoder();
const decoder = new TextDecoder();
export const protocol = 'dsh-replica/2';
export const api = '/api/m/v1/';
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function b64(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const chunks = [];
  for (let offset = 0; offset < input.length; offset += 8192) {
    chunks.push(String.fromCharCode(...input.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join('')).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function unb64(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('编码无效');
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
export async function fingerprint(rawKey) {
  return b64(await crypto.subtle.digest('SHA-256', unb64(rawKey)));
}
export async function newIdentity(extractable = false) {
  return crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, extractable, ['deriveBits']);
}
export async function publicText(key) {
  return b64(await crypto.subtle.exportKey('raw', key));
}
export async function trafficKeys(privateKey, peerRaw, hostRaw, deviceRaw) {
  const peer = await crypto.subtle.importKey('raw', unb64(peerRaw),
    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256);
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const salt = await crypto.subtle.digest('SHA-256', utf8.encode(hostRaw + '.' + deviceRaw));
  async function key(direction) {
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt,
      info: utf8.encode(protocol + '/' + direction) }, material,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  return { up: await key('request'), down: await key('response') };
}
// 方法进 AAD：GET 的加密信封走查询串，所以必须把方法绑定进去，否则同一段密文可以被
// 换到另一种动词上重放。
export function associated(epoch, method, action, id, frame) {
  return utf8.encode(JSON.stringify([protocol, epoch, method, api + action, id, frame]));
}
// GET 没有请求体，信封压成 "iv.data" 放进查询串。
export function packBox(box) { return box.iv + '.' + box.data; }
export function unpackBox(value) {
  const parts = String(value || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('信封无效');
  return { iv: parts[0], data: parts[1] };
}
export async function seal(key, aad, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad },
    key, utf8.encode(JSON.stringify(value)));
  return { iv: b64(iv), data: b64(data) };
}
export async function openBox(key, aad, box) {
  const iv = unb64(box.iv);
  if (iv.length !== 12) throw new Error('无效随机数');
  const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad },
    key, unb64(box.data));
  return JSON.parse(decoder.decode(raw));
}
