import { allowedShell, lanConnectSource, cloudConnections, digestToken, lanShellOrigins, shellOriginsPath, tokenPattern } from '../public/computer-routes.js';
import { reconcileLanDns } from './lan-dns.js';

const prefix = '/directory/v1/';
const reply = (status, data) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
function bearer(request) {
  const value = request.headers.get('Authorization')?.replace(/^Bearer /, '');
  return tokenPattern.test(value || '') ? value : null;
}
async function smallJson(request) {
  const reader = request.body?.getReader();
  if (!reader || Number(request.headers.get('content-length')) > 16_384) throw new Error('size');
  const decoder = new TextDecoder();
  let total = 0,
    result = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 16_384) {
        await reader.cancel();
        throw new Error('size');
      }
      result += decoder.decode(value, { stream: true });
    }
    return JSON.parse(result + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

// Only a paired owner authorizes new slots. The optional DNS operation publishes
// private IPs. Device keys, pairing tickets and chat payloads stay on the endpoints.
export class ComputerDirectory {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
    this.dnsJobs = new Map();
  }
  async fetch(request) {
    const match = /^\/directory\/v1\/([\w-]{43})(\/allow|\/lan-dns)?$/.exec(new URL(request.url).pathname);
    if (!match) return reply(404, {});
    const [, id, operation] = match;
    const token = bearer(request);
    if (operation === '/lan-dns') {
      if (request.method !== 'POST') return reply(405, {});
      if (!token || await digestToken(token) !== id ||
          (id !== this.env.OWNER_SLOT && !await this.storage.get('allow:' + id))) return reply(403, {});
      let data;
      try { data = await smallJson(request); } catch { return reply(400, {}); }
      if (this.dnsJobs.has(id)) return reply(429, {});
      this.dnsJobs.set(id, true);
      try {
        const status = await reconcileLanDns(this.env, id, data);
        return reply(status, {ok: status === 200});
      } catch (error) { return reply(502, {dns:error.dnsFailure || {step:'connection'}}); }
      finally { this.dnsJobs.delete(id); }
    }
    if (operation && request.method === 'POST') {
      const parent = request.headers.get('X-Directory-Parent');
      if (
        !token ||
        !tokenPattern.test(parent || '') ||
        (parent !== this.env.OWNER_SLOT && !(await this.storage.get('allow:' + parent))) ||
        (await this.storage.get('delegate:' + parent)) !== (await digestToken(token))
      )
        return reply(403, {});
      await this.storage.put('allow:' + id, true);
      return reply(200, { ok: true });
    }
    if (operation) return reply(405, {});
    if (request.method === 'GET') {
      const record = await this.storage.get('route:' + id);
      return record && Date.now() - record.stamp <= 300000 ? reply(200, record) : reply(404, {});
    }
    if (request.method !== 'PUT') return reply(405, {});
    if (!token || (await digestToken(token)) !== id) return reply(403, {});
    if (id !== this.env.OWNER_SLOT && !(await this.storage.get('allow:' + id))) return reply(403, {});
    let data;
    try {
      data = await smallJson(request);
    } catch {
      return reply(400, {});
    }
    if (
      !tokenPattern.test(data?.delegateHash || '') ||
      !Number.isSafeInteger(data?.stamp) ||
      Math.abs(data.stamp - Date.now()) > 120000 ||
      !/^[\w-]{16}$/.test(data.box?.iv || '') ||
      !/^[\w-]{22,12000}$/.test(data.box?.data || '')
    )
      return reply(400, {});
    const accepted = await this.storage.transaction(async (tx) => {
      const old = await tx.get('route:' + id);
      if (old && old.stamp >= data.stamp) return false;
      if ((await tx.get('delegate:' + id)) !== data.delegateHash)
        await tx.put('delegate:' + id, data.delegateHash);
      await tx.put('route:' + id, { stamp: data.stamp, box: { iv: data.box.iv, data: data.box.data } });
      return true;
    });
    return reply(accepted ? 200 : 409, { ok: accepted });
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const lanOrigins = lanShellOrigins((env.LAN_SHELL_ORIGINS || '').split(' '));
    if (url.pathname.startsWith(prefix)) {
      const origin = request.headers.get('Origin');
      if (origin && !allowedShell(origin, lanOrigins)) return reply(403, {});
      const headers = { 'Cache-Control': 'no-store', Vary: 'Origin' };
      if (origin) headers['Access-Control-Allow-Origin'] = origin;
      if (request.method === 'OPTIONS')
        return new Response(null, {
          status: 204,
          headers: {
            ...headers,
            'Access-Control-Allow-Methods': 'GET, POST, PUT',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Directory-Parent',
          },
        });
      if (url.pathname === shellOriginsPath) {
        return request.method === 'GET'
          ? Response.json({ origins: lanOrigins }, { headers })
          : reply(405, {});
      }
      const result = await env.COMPUTERS.get(env.COMPUTERS.idFromName('directory-v1')).fetch(request);
      return new Response(result.body, {
        status: result.status,
        headers: { ...headers, 'Content-Type': 'application/json' },
      });
    }
    if (!['GET', 'HEAD'].includes(request.method)) return reply(405, {});
    if (url.pathname === '/' || url.pathname === '/m')
      return Response.redirect(url.origin + '/m/' + url.search, 302);
    if (url.pathname === '/m/' || /^\/m\/open\/session-[\w-]{1,100}$/.test(url.pathname))
      url.pathname = '/m/index.html';
    if (!/^\/m\/[a-z\d][a-z\d._-]*$/i.test(url.pathname) || url.pathname.startsWith('/m/settings.'))
      return reply(404, {});
    const asset = await env.ASSETS.fetch(
      new Request(url, { method: request.method, headers: request.headers })
    );
    const headers = new Headers(asset.headers);
    headers.set('X-Replica-Shell', env.SHELL_VERSION);
    headers.set('Cache-Control', 'no-cache');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'no-referrer');
    const connections = cloudConnections(lanOrigins);
    headers.set(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self' " +
        [...connections, lanConnectSource].join(' ') +
        "; frame-src 'self' " +
        connections
          .filter((x) => x.startsWith('https://'))
          .join(' ') +
        "; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    );
    return new Response(asset.body, { status: asset.status, headers });
  },
};
