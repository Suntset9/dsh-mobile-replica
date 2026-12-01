import http from 'node:http';
import { mobileOrigin, forwardHeaders, desktopOnly } from './routes.js';
import { mobileShellVersion, serveMobileAsset } from './assets.js';
import { protocol } from '../public/protocol.js';
import { notificationSession } from '../public/notification-path.js';

async function isGateway(base, key) {
  try {
    const response = await fetch(base + '/api/m/v1/info', {
      signal: AbortSignal.timeout(1000), redirect: 'error',
    });
    if (response.ok && response.headers.get('content-type')?.includes('json')) {
      const info = await response.json();
      return info.protocol === protocol && typeof info.publicKey === 'string'
        && (key === undefined || info.publicKey === key);
    }
    await response.body?.cancel();
  } catch { /* The desktop listener can disappear while a request is connecting. */ }
  return false;
}

function unavailable(res) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '2' });
  res.end(JSON.stringify({ code: 'gateway-restarting', error: '桌面网关正在重连，请稍后再试' }));
}

export function createLanHandler({ origin, fixed, candidates, expectedKey, allowedOrigins, log = console.log }) {
  const version = mobileShellVersion();
  let active;
  let lookup;
  async function discover() {
    const key = expectedKey();
    if (key === null) return null;
    const tried = new Set();
    for (const base of [active, fixed]) {
      if (!base || tried.has(base)) continue;
      tried.add(base);
      if (await isGateway(base, key)) return base;
    }
    for (const base of candidates()) {
      if (!tried.has(base) && await isGateway(base, key)) return base;
      tried.add(base);
    }
    return null;
  }

  function upstream() {
    if (!lookup) {
      lookup = discover().then(found => {
        if (found && found !== active) log('[lan] 上游变更 → ' + found);
        active = found;
        return found;
      }).finally(() => { lookup = null; });
    }
    return lookup;
  }

  async function handle(req, res) {
    const url = new URL(req.url, origin);
    const path = url.pathname;
    const read = req.method === 'GET' || req.method === 'HEAD';
    const start = Date.now();
    res.once('finish', () => {
      if (res.statusCode === 200 && (path === '/api/m/v1/question/list' || path === '/api/m/v1/approval/list')) return;
      const device = /iPhone/.test(req.headers['user-agent'] || '') ? 'iphone' : 'other';
      log('[lan] ' + new Date().toISOString().slice(11, 19) + ' ' + req.method + ' ' + (notificationSession(path) ? '/m/open/:session' : path)
        + ' → ' + res.statusCode + ' ' + (Date.now() - start) + 'ms ' + device);
    });
    if (url.origin !== origin || desktopOnly(path)) {
      res.writeHead(403).end(); return;
    }
    if (!mobileOrigin(req,res,path,origin,allowedOrigins)) return;
    if (read && path === '/m') {
      res.writeHead(302, { Location: '/m/' + url.search }).end(); return;
    }
    if (read && path.startsWith('/m/') && serveMobileAsset(req, res, notificationSession(path) ? 'index.html' : path.slice(3), version)) return;
    const api = path.startsWith('/api/m/v1/') && (read || req.method === 'POST');
    if (!api && !(read && path.startsWith('/ext/'))) { res.writeHead(404).end(); return; }

    // Resolve the live listener before consuming the body. A changing desktop port
    // can then be followed on the first request, including a one-shot pair or send.
    const base = await upstream();
    if (res.destroyed) return;
    if (!base) { unavailable(res); return; }
    const relay = http.request(base + path + url.search, {
      method: req.method, headers: forwardHeaders(req.headers),
    }, source => {
      res.writeHead(source.statusCode, source.headers);
      source.on('error', () => res.destroy());
      source.pipe(res);
    });
    // Once forwarded, delivery can be ambiguous. Never replay a write here.
    relay.on('error', () => unavailable(res));
    res.once('close', () => relay.destroy());
    req.once('error', () => relay.destroy());
    req.pipe(relay);
  }
  return (req, res) => { handle(req, res).catch(error => {
    log('[lan] ' + error.message);
    unavailable(res);
  }); };
}
