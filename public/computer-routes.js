import { b64, unb64, seal, openBox } from './protocol.js';

// This private distribution belongs to one installation. Never accept a directory
// URL from a pairing code: its admission credential is scoped to this origin.
export const directoryOrigin = 'https://dsh.sunsetfield.xyz';
export const homeLan = 'https://192.168.50.26:3443';
export const directoryPath = '/directory/v1/';
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
export const quickName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export function quickSlug(origin) {
  const match = /^https:\/\/([a-z0-9-]+)\.trycloudflare\.com$/.exec(String(origin));
  return match && quickName.test(match[1]) ? match[1] : '';
}
export function validReader(value) {
  return value && tokenPattern.test(value.id) && tokenPattern.test(value.key);
}
export function validAdmission(value) {
  return value && tokenPattern.test(value.parent || '') && tokenPattern.test(value.token || '');
}
export function invitation(code, origin) {
  const slug = quickSlug(origin);
  return slug ? code + '.' + slug : code;
}
export function parseInvitation(input) {
  let code = String(input).trim();
  if (code.startsWith('https://')) {
    const link = new URL(code);
    if (
      (!allowedShell(link.origin) && link.origin !== globalThis.location?.origin) ||
      link.pathname !== '/m/' ||
      link.username ||
      link.password
    )
      throw new Error('请粘贴手机网关生成的配对码或链接');
    code = new URLSearchParams(link.hash.slice(1)).get('pair') || '';
  }
  const [host, secret, slug, ...extra] = code.split('.');
  if (
    !tokenPattern.test(host || '') ||
    !tokenPattern.test(secret || '') ||
    extra.length ||
    (slug !== undefined && !quickName.test(slug))
  )
    throw new Error('请输入电脑上生成的完整配对码');
  return { host, secret, origin: slug ? 'https://' + slug + '.trycloudflare.com' : '' };
}
async function boxKey(reader) {
  return crypto.subtle.importKey('raw', unb64(reader.key), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}
function addressContext(reader, host, stamp) {
  return new TextEncoder().encode(JSON.stringify(['dsh-addresses/1', reader.id, host, stamp]));
}
export async function encodeRecord(reader, host, items, stamp) {
  return { stamp, box: await seal(await boxKey(reader), addressContext(reader, host, stamp), items) };
}
export async function decodeRecord(reader, host, record) {
  if (!Number.isSafeInteger(record?.stamp) || Math.abs(Date.now() - record.stamp) > 300_000)
    throw new Error('电脑的线路公告已过期');
  return openBox(await boxKey(reader), addressContext(reader, host, record.stamp), record.box);
}
export async function digestToken(token) {
  return b64(await crypto.subtle.digest('SHA-256', unb64(token)));
}
export function allowedShell(origin) {
  return origin === directoryOrigin || origin === homeLan;
}
export function cloudConnections() {
  return [directoryOrigin, homeLan, 'https://*.trycloudflare.com', 'wss://*.trycloudflare.com'];
}
