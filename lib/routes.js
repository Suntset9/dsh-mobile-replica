import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataRoot } from './paths.js';
import { privateIPv4 } from './lan-address.js';
import { isLanOrigin, lanShellOrigins, publicLanRoute } from '../public/computer-routes.js';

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

export function hasStandaloneLan(root) {
  return serviceDirectory(root).some(row => row.kind === 'route' && row.autoLan);
}

function readLanListener(root, file) {
  try {
    const state = JSON.parse(readFileSync(join(root,file),'utf8'));
    const url = new URL(state.origin);
    const age = Date.now() - state.updatedAt;
    if (url.protocol !== 'https:' || url.origin !== state.origin || !(publicLanRoute(state.origin) || /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(url.hostname)) ||
        !Number.isFinite(age) || age < -5000 || age > 90000 || !Array.isArray(state.addresses)) return null;
    const addresses = state.addresses.filter(privateIPv4);
    return addresses.length ? {origin:url.origin, addresses, port:Number(url.port || 443)} : null;
  } catch { return null; }
}

export function liveLan(root = dataRoot()) {
  return readLanListener(root,'desktop-lan-listener.json') || readLanListener(root,'lan-listener.json');
}

export function routeList(root) {
  const routes = serviceDirectory(root).filter(e => e.kind === 'route');
  const lan = liveLan(root);
  const items = routes.filter(row => !row.autoLan).map(e => ({name:e.name,origin:new URL(e.url).origin}));
  if (lan) return [{name:routes.find(row => row.autoLan)?.name || '局域网',origin:lan.origin},
    ...items.filter(row => row.origin !== lan.origin)].slice(0,12);
  return items.slice(0,12);
}

// Retired numeric addresses remain page origins for existing icons, never candidate routes.
export function routeOrigins(root) {
  try {
    const configured = serviceDirectory(root).filter(row => row.kind === 'route' && row.autoLan);
    const previous = lanShellOrigins(configured.flatMap(row => [new URL(row.url).origin, ...(Array.isArray(row.legacyOrigins) ? row.legacyOrigins : [])]));
    return [...new Set([...routeList(root).map(row => row.origin), ...previous])];
  } catch { return []; }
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
    if (req.headers['access-control-request-private-network'] === 'true' && isLanOrigin(own))
      res.setHeader('Access-Control-Allow-Private-Network','true');
    res.setHeader('Access-Control-Max-Age','600');
    res.writeHead(204).end(); return false;
  }
  return true;
}

export function desktopOnly(path) {
  return path === '/m/panel' || path.startsWith('/m/panel/') || /^\/m\/settings\.(?:html|css|js)$/.test(path);
}

export function forwardHeaders(headers) {
  const out = {};
  for (const name of ['content-type','accept','accept-encoding','if-none-match','last-event-id','range','if-range'])
    if (headers[name]) out[name] = headers[name];
  return out;
}
