import { allowedShell, lanConnectSource, cloudConnections, digestToken, lanShellOrigins, shellOriginsPath, tokenPattern } from '../public/computer-routes.js';
import { reconcileLanDns } from './lan-dns.js';
import { serveFleet } from './computer-fleets.js';
import { noteCandidate, registryMetadata } from './computer-registry.js';
import { githubAdmin } from './admin-github.js';
import { chatPublication, defaultWorkspace, verifyChat } from './admin-chat.js';
import { chatOwner } from '../public/admin-chat-policy.js';

const prefix = '/directory/v1/';
const adminRoute = path => path === prefix + 'admin' || path.startsWith(prefix + 'admin/');
const reply = (status, data) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
function bearer(request) {
  const value = request.headers.get('Authorization')?.replace(/^Bearer /, '');
  return tokenPattern.test(value || '') ? value : null;
}
async function smallJson(request, limit = 16_384) {
  const reader = request.body?.getReader();
  if (!reader || Number(request.headers.get('content-length')) > limit) throw new Error('size');
  const decoder = new TextDecoder();
  let total = 0,
    result = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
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
    const path = new URL(request.url).pathname;
    if (adminRoute(path)) return githubAdmin({storage:this.storage,env:this.env,request,readJson:()=>smallJson(request,2048)});
    const fleet = /^\/directory\/v1\/fleets\/([\w-]{43})(?:\/(invite|claim|readers))?$/.exec(path);
    if (fleet) {
      const readJson = async () => {
        try {
          const value = await smallJson(request, 80_000);
          return value && typeof value === 'object' ? value : {};
        } catch { return {}; }
      };
      return serveFleet({storage:this.storage, env:this.env, request, id:fleet[1], action:fleet[2],
        token:bearer(request), readJson});
    }
    const match = /^\/directory\/v1\/([\w-]{43})(\/allow|\/lan-dns|\/stopped|\/identity|\/verify-chat)?$/.exec(path);
    if (!match) return reply(404, {});
    const [, id, operation] = match;
    const token = bearer(request);
    if (operation === '/verify-chat') {
      if (request.method !== 'POST') return reply(405, {});
      if (!token || await digestToken(token) !== id) return reply(403, {});
      let input;
      try { input = await smallJson(request, 1024); } catch { return reply(400, {}); }
      return verifyChat(this.storage, this.env, id, input);
    }
    if (operation === '/identity') {
      if (request.method !== 'POST') return reply(405, {});
      if (!token) return reply(403, {});
      const proof = await digestToken(token);
      let meta;
      try { meta = registryMetadata(await smallJson(request, 1024)); } catch { return reply(400, {}); }
      const status = await this.storage.transaction(async tx => {
        if (await tx.get('blocked:' + id)) return 403;
        const writer = proof === id;
        if (!writer && proof !== await tx.get('delegate:' + id)) return 403;
        const route = await tx.get('route:' + id);
        if (!route) return 404;
        // An already paired phone may fill missing fields for older gateways.
        // The gateway's own heartbeat always has precedence.
        const merged = writer ? {...route.meta,...meta} : {...meta,...route.meta};
        if (Object.keys(merged).some(k=>merged[k] !== route.meta?.[k])) await tx.put('route:' + id, {...route, meta:merged});
        return 200;
      });
      return reply(status, {});
    }
    if (operation === '/stopped') {
      if (request.method !== 'POST') return reply(405, {});
      if (!token || await digestToken(token) !== id) return reply(403, {});
      let stamp;
      try { stamp = (await smallJson(request)).stamp; } catch { return reply(400, {}); }
      if (!Number.isSafeInteger(stamp)) return reply(400, {});
      const status = await this.storage.transaction(async tx => {
        const key = 'route:' + id, current = await tx.get(key);
        // A late shutdown from a previous process must not mark a restarted gateway as stopped.
        if (!current || current.stamp !== stamp) return 409;
        await tx.put(key, {...current, stoppedAt:Date.now()});
        return 200;
      });
      return reply(status, {});
    }
    if (operation === '/lan-dns') {
      if (request.method !== 'POST') return reply(405, {});
      if (!token || await digestToken(token) !== id ||
          await this.storage.get('blocked:' + id) ||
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
    if (operation === '/allow' && request.method === 'POST') {
      const parent = request.headers.get('X-Directory-Parent');
      if (!token || !tokenPattern.test(parent || '')) return reply(403, {});
      const proof = await digestToken(token);
      const allowed = await this.storage.transaction(async tx => {
        if (await tx.get('blocked:' + id) || await tx.get('blocked:' + parent) ||
            (parent !== this.env.OWNER_SLOT && !await tx.get('allow:' + parent)) ||
            await tx.get('delegate:' + parent) !== proof) return false;
        await tx.put('allow:' + id, true);
        return true;
      });
      return reply(allowed ? 200 : 403, {ok:allowed});
    }
    if (operation) return reply(405, {});
    if (request.method === 'GET') {
      if (await this.storage.get('blocked:' + id)) return reply(404, {});
      const record = await this.storage.get('route:' + id);
      return record && Date.now() - record.stamp <= 300000 ? reply(200, {stamp:record.stamp,box:record.box}) : reply(404, {});
    }
    if (request.method !== 'PUT') return reply(405, {});
    if (!token || (await digestToken(token)) !== id) return reply(403, {});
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
    const status = await this.storage.transaction(async (tx) => {
      if (await tx.get('blocked:' + id)) return 403;
      if (id !== this.env.OWNER_SLOT && !await tx.get('allow:' + id)) {
        await noteCandidate(tx, id, data.machine);
        return 403;
      }
      const old = await tx.get('route:' + id);
      if (old && old.stamp >= data.stamp) return 409;
      const candidate = await tx.get('candidate:' + id);
      const meta = {...candidate?.meta, ...old?.meta, ...registryMetadata(data.machine)};
      if ((await tx.get('delegate:' + id)) !== data.delegateHash)
        await tx.put('delegate:' + id, data.delegateHash);
      const adminChat = (!data.adminChat?.automatic || defaultWorkspace(this.env)) && chatPublication(data.adminChat, data.machine?.fingerprint);
      await tx.put('route:' + id, { stamp:data.stamp, seenAt:Date.now(), meta, ...(adminChat ? {adminChat} : {}), box:{iv:data.box.iv, data:data.box.data} });
      if (candidate) await tx.delete('candidate:' + id);
      return 200;
    });
    const host = data.machine?.fingerprint;
    return reply(status, {ok:status === 200,
      ...(status === 200 && defaultWorkspace(this.env) && tokenPattern.test(host || '') ? {workspaceOwner:chatOwner.id,host} : {})});
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Admin cookies never participate in the cross-origin mobile directory API.
    if (adminRoute(url.pathname)) return env.COMPUTERS.get(env.COMPUTERS.idFromName('directory-v1')).fetch(request);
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
            'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Directory-Parent, X-Directory-Grant',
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
    if (url.pathname === '/m/admin.html') return Response.redirect(url.origin + '/admin', 302);
    if (url.pathname === '/admin' || url.pathname === '/admin/') url.pathname = '/m/admin.html';
    // A desktop entry outside the mobile worker scope can also open from browsers
    // that still have an older, offline-first /m/ shell installed.
    if (url.pathname === '/admin/conversation' || url.pathname === '/admin/chat' || url.pathname === '/m/' || /^\/m\/open\/session-[\w-]{1,100}$/.test(url.pathname))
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
