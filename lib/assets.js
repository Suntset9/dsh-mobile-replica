import { brotliCompressSync, gzipSync, constants } from 'node:zlib';
import { createHash } from 'node:crypto';
import { routeOrigins } from './routes.js';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { lanConnectSource, cloudConnections } from '../public/computer-routes.js';

const publicDir = new URL('../public/', import.meta.url);
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.txt':'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

const assets = new Map();
// Kept by each listener until it is reloaded, including when the desktop reuses this module.
export function mobileVersion() {
  return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
}
export function mobileShellVersion() {
  const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  return pkg.mobileShellVersion || pkg.version;
}
function accepted(value) {
  const q = new Map(String(value || '').split(',').map(entry => {
    const [encoding,weight] = entry.trim().toLowerCase().split(/\s*;\s*q=/);
    return [encoding,weight === undefined ? 1 : Number(weight)];
  }));
  return ['br','gzip'].filter(e => (q.get(e) ?? q.get('*') ?? 0) > 0)
    .sort((a,b) => (q.get(b) ?? q.get('*')) - (q.get(a) ?? q.get('*')))[0];
}

export function serveMobileAsset(req, res, name, release) {
  const file = name || 'index.html';
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(file)) return false;
  let location = new URL(file,publicDir);
  if (file === 'qr-reader.js') location=createRequire(import.meta.url).resolve('jsqr');
  if (file === 'qr-reader-license.txt') location=join(dirname(createRequire(import.meta.url).resolve('jsqr/package.json')),'LICENSE');
  let asset = assets.get(file);
  try {
    const stat = statSync(location);
    if (!stat.isFile()) return false;
    if (!asset || stat.mtimeMs !== asset.mtime || stat.size !== asset.content.length) {
      const content = readFileSync(location);
      asset = {content,mtime:stat.mtimeMs,tag:createHash('sha256').update(content).digest('base64url')};
      assets.set(file,asset);
    }
  } catch (error) {
    if (['ENOENT','ENOTDIR','EISDIR'].includes(error.code)) return false;
    throw error;
  }
  const origins = file === 'index.html' || file === 'computers.html' ? [...new Set([...routeOrigins(),...cloudConnections()])] : [];
  const policy = origins.length ? ' '+[...origins, lanConnectSource].join(' ') : '';
  const framePolicy = origins.filter(origin => origin.startsWith('https://')).map(origin => ' ' + origin).join('');
  const tag = 'W/"'+asset.tag+(origins.length ? '-'+createHash('sha256').update(policy).digest('hex').slice(0,16) : '')+'"';
  const headers = {
    'X-Replica-Shell':release, 'ETag':tag, 'Vary':'Accept-Encoding',
    'Content-Type': mime[extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self'"+policy+"; frame-src 'self'"+framePolicy+"; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  };
  if ((req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(tag)) {
    res.writeHead(304,headers).end(); return true;
  }
  let content = asset.content;
  const encoding = content.length >= 768 && /\.(?:js|css|html|json|webmanifest|svg)$/.test(file)
    ? accepted(req.headers['accept-encoding']) : null;
  if (encoding) {
    content = asset[encoding] ||= (encoding === 'br' ? brotliCompressSync(asset.content,{params:{[constants.BROTLI_PARAM_QUALITY]:4}}) : gzipSync(asset.content));
    headers['Content-Encoding'] = encoding;
  }
  res.writeHead(200,{...headers,'Content-Length':content.length});
  res.end(req.method === 'HEAD' ? undefined : content);
  return true;
}
