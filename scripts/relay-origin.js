import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLanHandler } from '../lib/lan-proxy.js';
import { dataRoot, dshHome, stateRoot } from '../lib/paths.js';
import { desktopCandidates } from '../lib/desktop-listeners.js';

const origin = new URL(process.env.REPLICA_PUBLIC_ORIGIN || '');
if (
  origin.protocol !== 'https:' ||
  origin.href !== origin.origin + '/' ||
  origin.username ||
  origin.password
)
  throw new Error('REPLICA_PUBLIC_ORIGIN 需要自有 HTTPS 来源');
const port = Number(process.env.REPLICA_RELAY_PORT || 4344);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('中转端口无效');
const fixed = new URL(process.env.REPLICA_UPSTREAM || 'http://127.0.0.1:3081');
if (
  fixed.protocol !== 'http:' ||
  !['127.0.0.1', '[::1]'].includes(fixed.hostname) ||
  fixed.origin + '/' !== fixed.href
)
  throw new Error('上游应为 Mac 回环监听地址');
const file = join(stateRoot(dshHome(dataRoot())), 'identity.json');
const expectedKey = () => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')).publicKey || null;
  } catch {
    return null;
  }
};
http
  .createServer(
    createLanHandler({
      origin: origin.origin,
      fixed: fixed.origin,
      expectedKey,
      candidates: desktopCandidates,
      log: () => {},
    })
  )
  .listen(port, '127.0.0.1', () => console.log('手机中转入口已绑定 Mac 回环端口 ' + port));
