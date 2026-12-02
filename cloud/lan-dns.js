import { directoryLanName, tokenPattern } from '../public/computer-routes.js';

const owner = 'DSH Mobile LAN';
function privateAddress(ip) {
  if (typeof ip !== 'string' || !/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ip)) return false;
  const octets = ip.split('.').map(Number);
  return octets.every(n => n < 256) && (octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31));
}

// The writer can only manage the A record and DNS-01 proof for its own opaque hostname.
export async function reconcileLanDns(env, slot, data, request = fetch) {
  const host = directoryLanName(slot);
  const address = data?.action === 'addresses';
  if (address ? (!Array.isArray(data.addresses) || data.addresses.length > 8 || !data.addresses.every(privateAddress)) :
    (!['present','clear'].includes(data?.action) || typeof data?.proof !== 'string' || !tokenPattern.test(data.proof))) return 400;
  if (!/^[0-9a-f]{32}$/.test(env.LAN_DNS_ZONE_ID || '') || !env.LAN_DNS_TOKEN) return 503;
  const base = 'https://api.cloudflare.com/client/v4/zones/' + env.LAN_DNS_ZONE_ID + '/dns_records';
  const headers = { Authorization: 'Bearer ' + env.LAN_DNS_TOKEN, 'Content-Type': 'application/json' };
  const type = address ? 'A' : 'TXT';
  const name = address ? host : '_acme-challenge.' + host;
  const values = new Set(address ? data.addresses : data.action === 'present' ? [data.proof] : []);
  async function call(path, options) {
    const step = options?.method ? 'apply' : 'list';
    // Workers supports manual redirects. A redirect must never receive the authorization header.
    const response = await request(base + path, { ...options, headers, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.success) {
      const code = result?.errors?.[0]?.code;
      const failure = new Error('DNS provider request failed');
      failure.dnsFailure = {step, status:response.status};
      if (Number.isSafeInteger(code)) failure.dnsFailure.code = code;
      throw failure;
    }
    return result.result;
  }
  const records = await call('?name=' + encodeURIComponent(name) + '&per_page=100');
  const deletes = [];
  for (const record of records) {
    if (record.name !== name) continue;
    if (record.type === 'CNAME' || (address && record.type === 'AAAA')) return 409;
    if (record.type !== type) continue;
    if (record.comment !== owner) return 409;
    const content = type === 'TXT' ? record.content.replace(/^"(.*)"$/, '$1') : record.content;
    if (data.action === 'clear' && content !== data.proof) continue;
    if (!record.proxied && values.delete(content)) continue;
    deletes.push({ id: record.id });
  }
  const posts = Array.from(values, content => ({ type, name, content, ttl: 60, proxied: false, comment: owner }));
  if (deletes.length || posts.length) await call('/batch', {method:'POST',body:JSON.stringify({deletes,posts})});
  return 200;
}
