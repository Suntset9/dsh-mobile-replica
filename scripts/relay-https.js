import https from 'node:https';
import { mobileOrigin, forwardHeaders, desktopOnly } from '../lib/routes.js';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function publicRelay({ origin, upstreamPort, tls, allowedOrigins }) {
  const expected = new URL(origin);
  if (
    expected.protocol !== 'https:' ||
    expected.origin + '/' !== expected.href ||
    !Number.isInteger(upstreamPort) ||
    upstreamPort < 1 ||
    upstreamPort > 65535
  )
    throw new Error('公网来源或本机隧道端口无效');
  return https.createServer({ ...tls, minVersion: 'TLSv1.2' }, (req, res) => {
    let url, path;
    try {
      url = new URL(req.url, expected);
      path = decodeURIComponent(url.pathname);
    } catch {
      return res.writeHead(400).end();
    }
    const read = ['GET', 'HEAD'].includes(req.method);
    if (
      req.headers.host !== expected.host ||
      url.origin !== expected.origin ||
      /(?:^|\/)\.\.(?:\/|$)|\\|%[0-9a-f]{2}/i.test(path) ||
      desktopOnly(path) ||
      !(
        (read && (path === '/m' || path.startsWith('/m/') || path.startsWith('/ext/'))) ||
        ((read || req.method === 'POST' || req.method === 'OPTIONS') && path.startsWith('/api/m/v1/'))
      )
    )
      return res.writeHead(403).end();
    if (!mobileOrigin(req,res,path,expected.origin,allowedOrigins)) return;
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: upstreamPort,
        method: req.method,
        path: url.pathname + url.search,
        headers: forwardHeaders(req.headers, path === '/api/m/v1/push/subscribe' && (req.headers.origin || expected.origin)),
      },
      (source) => {
        res.writeHead(source.statusCode, source.headers);
        source.once('error', () => res.destroy());
        source.pipe(res);
      }
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(503, { 'retry-after': '2' });
      res.end();
    });
    req.on('error', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tls = () => ({
    cert: readFileSync(process.env.REPLICA_TLS_CERT),
    key: readFileSync(process.env.REPLICA_TLS_KEY),
  });
  const server = publicRelay({
    origin: process.env.REPLICA_PUBLIC_ORIGIN,
    upstreamPort: Number(process.env.REPLICA_TUNNEL_PORT || 14344),
    tls: tls(),
  });
  process.on('SIGHUP', () => {
    try {
      server.setSecureContext(tls());
    } catch {
      console.error('证书重载失败，继续使用原证书');
    }
  });
  server.listen(Number(process.env.REPLICA_HTTPS_PORT || 443), process.env.REPLICA_BIND || '0.0.0.0');
}
