import { b64, unb64, seal, openBox } from './protocol.js';

// All computers in this deployment share a phone entry. A QR never chooses the
// directory that receives an enrollment credential.
export const directoryOrigin = 'https://dsh.sunsetfield.xyz';
export const phoneEntry = directoryOrigin + '/m/';
export const directoryPath = '/directory/v1/';
export const shellOriginsPath = directoryPath + 'shell-origins';
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
export const lanDomain = 'lan.sunsetfield.xyz';
export const lanPorts = [3443,3444,3445,3446,3447,3448,3449,3450];
export function directoryLanName(slot) {
  if (!tokenPattern.test(slot)) throw new Error('无效的电脑登记编号');
  const label = Array.from(unb64(slot).subarray(0,16), byte => byte.toString(16).padStart(2,'0')).join('');
  return 'h-' + label + '.' + lanDomain;
}
export function publicLanRoute(origin, slot) {
  try {
    const url = new URL(origin);
    const suffix = '.' + lanDomain;
    return url.protocol === 'https:' && origin === url.origin && lanPorts.includes(Number(url.port)) &&
      (slot ? url.hostname === directoryLanName(slot) :
        url.hostname.endsWith(suffix) && /^h-[0-9a-f]{32}$/.test(url.hostname.slice(0,-suffix.length)));
  } catch { return false; }
}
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
export function parseInvitation(input, trustedOrigins = []) {
  let code = String(input).trim();
  if (code.startsWith('https://')) {
    const link = new URL(code);
    if (
      (!allowedShell(link.origin, trustedOrigins) && link.origin !== globalThis.location?.origin) ||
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
export function isLanOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== value) return false;
    const host = url.hostname;
    return publicLanRoute(value) || /^(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d+){2}$/.test(host) ||
      /^\[f[cd][\da-f]{2}:/.test(host) ||
      /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+local$/.test(host);
  } catch { return false; }
}
export function lanShellOrigins(values) {
  return [...new Set((Array.isArray(values) ? values : []).filter(isLanOrigin))].slice(0, 12);
}
export const lanConnectSource = lanPorts.flatMap(port => ['https://*.local:' + port, 'https://*.' + lanDomain + ':' + port]).join(' ');
export function isBonjourRoute(origin) {
  const match = typeof origin === 'string' && /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local:(\d+)$/.exec(origin);
  return !!match && lanPorts.includes(Number(match[1]));
}
export function allowedShell(origin, trustedOrigins = []) {
  return origin === directoryOrigin || trustedOrigins.includes(origin);
}

// A legacy LAN-installed icon can also connect from 5G. Only its exact HTTPS
// origin needs approval. Never use these origins as addresses of a new computer.
let policy, refreshAt = 0;
async function deploymentLanOrigins() {
  if (!policy || Date.now() >= refreshAt) {
    refreshAt = Date.now() + 300_000;
    policy = fetch(directoryOrigin + shellOriginsPath, {
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3500),
    }).then(async response => {
      if (!response.ok) throw new Error('无法读取主屏幕来源');
      return lanShellOrigins((await response.json()).origins);
    }).catch(() => { refreshAt = Date.now() + 5000; return []; });
  }
  return policy;
}
export async function trustedLanShell(origin) {
  return isLanOrigin(origin) && (await deploymentLanOrigins()).includes(origin);
}
export async function readInvitation(input) {
  const code = String(input).trim();
  const origin = code.startsWith('https://') ? new URL(code).origin : '';
  if (origin !== globalThis.location?.origin && await trustedLanShell(origin))
    return parseInvitation(code, [origin]);
  return parseInvitation(code);
}
export function cloudConnections(lanOrigins = []) {
  return [directoryOrigin, ...lanOrigins, 'https://*.trycloudflare.com', 'wss://*.trycloudflare.com'];
}
