import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';

// The native Codex client performs TLS and authentication. This loopback endpoint only
// opens a TCP connection to an official service using its DNS-over-HTTPS address.
export async function startChatgptDns() {
  const secret = randomBytes(32).toString('hex');
  const auth = 'Basic ' + Buffer.from('codex:' + secret).toString('base64');
  const cache = new Map();
  const sockets = new Set();
  const server = http.createServer((req, res) => res.writeHead(405).end());
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });

  async function addresses(host) {
    const saved = cache.get(host);
    if (saved?.until > Date.now()) return saved.values;
    const url = new URL('https://cloudflare-dns.com/dns-query');
    url.search = new URLSearchParams({ name: host, type: 'A' }).toString();
    const response = await fetch(url, {
      headers: { Accept: 'application/dns-json' },
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) throw new Error('DNS lookup failed');
    const records = (await response.json()).Answer?.filter((rr) => rr.type === 1 && net.isIPv4(rr.data));
    if (!records?.length) throw new Error('No IPv4 addresses');
    const values = records.map((rr) => rr.data);
    const ttl = Math.max(0, Math.min(300, ...records.map((rr) => Number(rr.TTL) || 0)));
    cache.set(host, { values, until: Date.now() + ttl * 1000 });
    return values;
  }

  server.on('connect', async (req, client, head) => {
    if (req.headers['proxy-authorization'] !== auth) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Codex Mobile"\r\n\r\n');
      return;
    }
    const target = /^((?:[a-z0-9-]+\.)*(?:chatgpt\.com|openai\.com)):443$/i.exec(req.url);
    if (!target) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const host = target[1].toLowerCase();
    const candidates = await addresses(host).catch(() => []);
    for (const address of [...candidates, host]) {
      if (client.destroyed) return;
      const remote = net.connect(443, address);
      const cancel = () => remote.destroy(new Error('Client disconnected'));
      client.once('close', cancel);
      const timer = setTimeout(() => remote.destroy(new Error('Connection timeout')), 5000);
      try {
        await once(remote, 'connect');
      } catch {
        client.off('close', cancel);
        remote.destroy();
        continue;
      } finally {
        clearTimeout(timer);
      }
      remote.on('error', () => client.destroy());
      remote.once('close', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) remote.write(head);
      client.pipe(remote).pipe(client);
      return;
    }
    if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://codex:' + secret + '@127.0.0.1:' + server.address().port,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
