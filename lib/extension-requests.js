import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request } from 'node:https';
import { HttpError } from './store.js';

export async function extensionFetch(input, origins) {
  let url;
  try {
    url = new URL(input);
  } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password || !origins.includes(url.origin))
    throw new HttpError(403, '扩展未声明这个 HTTPS 来源');
  // Pin the resolved public IPv4 address for this one request. Redirects are returned as failures.
  const host = url.hostname;
  if (isIP(host) || !host.includes('.') || host.endsWith('.local'))
    throw new HttpError(403, '请选择公开 HTTPS 域名');
  const ips = await lookup(host, { family: 4, all: true });
  const internal = (address) => {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2)) ||
      (a === 198 && (b === 18 || b === 19))
    );
  };
  if (!ips.length || ips.some((i) => internal(i.address)))
    throw new HttpError(403, '这个来源没有公共网络地址');
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'GET',
        agent: false,
        family: 4,
        autoSelectFamily: false,
        signal: AbortSignal.timeout(8000),
        lookup: (_name, opts, cb) => (opts.all ? cb(null, [ips[0]]) : cb(null, ips[0].address, 4)),
        headers: { accept: 'application/json,text/plain' },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.destroy();
          reject(new HttpError(400, '扩展请求不跟随重定向'));
          return;
        }
        const chunks = [];
        let length = 0;
        res.on('error', reject);
        res.on('data', (chunk) => {
          length += chunk.length;
          if (length > 512 * 1024) {
            res.destroy(new HttpError(413, '扩展回复过大'));
          } else chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}
