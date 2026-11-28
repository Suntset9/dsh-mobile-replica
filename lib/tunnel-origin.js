import http from 'node:http';
import { once } from 'node:events';
import { createWebSocketStream, WebSocketServer } from 'ws';
import { mobileOrigin } from './routes.js';
import { allowedShell, directoryOrigin, homeLan } from '../public/computer-routes.js';

// The tunnel gets a private loopback listener, never the Harness desktop port.
export async function openTunnelOrigin(handle, extraOrigins = []) {
  const origins = [directoryOrigin, homeLan, ...extraOrigins];
  const server = http.createServer((req, res) => {
    let path;
    try {
      path = new URL(req.url, 'http://localhost').pathname;
    } catch {
      res.writeHead(400).end();
      return;
    }
    const api = path.startsWith('/api/m/v1/');
    const ext = path.startsWith('/ext/') && ['GET', 'HEAD'].includes(req.method);
    if ((!api && !ext) || !['GET', 'POST', 'HEAD', 'OPTIONS'].includes(req.method)) {
      res.writeHead(404).end();
      return;
    }
    if (!mobileOrigin(req, res, path, '', () => origins)) return;
    // Policy was applied here. The inner listener's Host is its local ephemeral port.
    delete req.headers.origin;
    handle(req, res);
  });
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 });
  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (
      url.origin !== 'http://localhost' ||
      url.pathname !== '/api/m/v1/events/stream' ||
      req.method !== 'GET' ||
      (req.headers.origin && !allowedShell(req.headers.origin) && !extraOrigins.includes(req.headers.origin))
    ) {
      socket.destroy();
      return;
    }
    const upstream = http.get(
      { hostname: '127.0.0.1', port: server.address().port, path: url.pathname + url.search },
      (source) => {
        if (
          source.statusCode !== 200 ||
          socket.destroyed ||
          !source.headers['content-type']?.startsWith('text/event-stream')
        ) {
          source.destroy();
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        sockets.handleUpgrade(req, socket, head, (ws) => {
          const outgoing = createWebSocketStream(ws);
          source.pipe(outgoing);
          outgoing.on('error', () => ws.terminate());
          ws.on('message', () => ws.close(1008));
          source.on('error', () => ws.terminate());
          ws.once('close', () => upstream.destroy());
        });
      }
    );
    socket.once('close', () => upstream.destroy());
    socket.once('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    close() {
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
