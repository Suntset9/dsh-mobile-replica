import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataRoot } from './paths.js';

// Only directories maintained on the Mac supply additional origins. Route URLs carry no credentials or paths.
export function serviceDirectory(root = dataRoot()) {
  let entries;
  try { entries = JSON.parse(readFileSync(join(root,'mobile-services.json'),'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (!Array.isArray(entries)) throw new Error('Mac 上的服务目录无效');
  return entries.filter(e => {
    if (!e || !['route','computer','desktop','preview'].includes(e.kind) ||
        !/^[a-z0-9-]{1,60}$/.test(e.id) || typeof e.name !== 'string' || !e.name.trim()) return false;
    try {
      const url = new URL(e.url);
      if (url.username || url.password || url.search || url.hash) return false;
      if (e.kind === 'route' && !['/','/m','/m/'].includes(url.pathname)) return false;
      return url.protocol === 'https:' || (e.kind === 'preview' && url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname));
    } catch { return false; }
  });
}

export function routeList(root) {
  return serviceDirectory(root).filter(e => e.kind === 'route')
    .map(e => ({name:e.name,origin:new URL(e.url).origin})).slice(0,12);
}

export function routeOrigins() {
  try { return [...new Set(routeList().map(e => e.origin))]; } catch { return []; }
}

// CORS is limited to the encrypted mobile API and its identity/health probes.
export function mobileOrigin(req,res,path,own,allowed = routeOrigins) {
  const origin = req.headers.origin;
  if (!origin || origin === own) return true;
  if (!path.startsWith('/api/m/v1/') || !allowed().includes(origin)) {
    res.writeHead(403).end(); return false;
  }
  res.setHeader('Vary','Origin');
  res.setHeader('Access-Control-Allow-Origin',origin);
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods','GET, HEAD, POST');
    res.setHeader('Access-Control-Allow-Headers','Content-Type');
    res.setHeader('Access-Control-Max-Age','600');
    res.writeHead(204).end(); return false;
  }
  return true;
}

export function desktopOnly(path) {
  return path === '/m/panel' || path.startsWith('/m/panel/') || /^\/m\/settings\.(?:html|css|js)$/.test(path);
}

export function forwardHeaders(headers, subscriptionOrigin) {
  const out = {};
  for (const name of ['content-type','accept','accept-encoding','if-none-match','last-event-id','range','if-range'])
    if (headers[name]) out[name] = headers[name];
  if (subscriptionOrigin) out['x-replica-pwa-origin'] = subscriptionOrigin;
  return out;
}
