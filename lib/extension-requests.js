import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { request } from 'node:https';
import { HttpError } from './store.js';

export function isPublicIPv4(address) {
  if (!isIPv4(address)) return false;
  const [a,b,c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

export async function resolvePublic(url, signal, resolve = lookup) {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || !host.includes('.') ||
      host.startsWith('[') || isIPv4(host) || host.endsWith('.local') || host.endsWith('.localhost'))
    throw new HttpError(403, '请选择公开 HTTPS 域名');
  signal.throwIfAborted();
  let abort;
  const deadline = new Promise((_, reject) => {
    abort = () => reject(new HttpError(504,'域名解析超时'));
    signal.addEventListener('abort', abort, { once:true });
  });
  try {
    const ips = await Promise.race([resolve(host,{family:4,all:true}), deadline]);
    if (!ips.length || ips.some(ip => !isPublicIPv4(ip.address))) throw new HttpError(403, '这个来源没有公共网络地址');
    return ips[0];
  } finally { signal.removeEventListener('abort',abort); }
}

// Mac operators may explicitly trust a single private market index. Paired devices cannot set this exception.
export async function httpsText(url, { limit, timeout, accept, trusted = false }) {
  const signal = AbortSignal.timeout(timeout);
  const ip = trusted ? undefined : await resolvePublic(url, signal);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent:false, signal, headers:{accept},
      ...(ip ? {family:4, autoSelectFamily:false, lookup:(_name,opts,cb) => opts.all ? cb(null,[ip]) : cb(null,ip.address,4)} : {}),
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.destroy(); reject(new HttpError(400, '请求不跟随重定向')); return;
      }
      let length = 0;
      const chunks = [];
      res.on('error',reject);
      res.on('data',chunk => {
        length += chunk.length;
        if (length > limit) res.destroy(new HttpError(413,'回复超过大小限制'));
        else chunks.push(chunk);
      });
      res.on('end',() => resolve({status:res.statusCode,text:Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error',reject);
    req.end();
  });
}

export async function extensionFetch(input, origins) {
  let url;
  try { url = new URL(input); } catch {}
  if (!url || !origins.includes(url.origin)) throw new HttpError(403,'扩展未声明这个 HTTPS 来源');
  return httpsText(url,{limit:512*1024,timeout:8000,accept:'application/json,text/plain'});
}
