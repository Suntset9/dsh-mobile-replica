import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { withPhoneHost, until } from './phone-host-fixture.js';
import { publicRelay } from '../scripts/relay-https.js';
const port = async () => {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
};
await withPhoneHost(async ({ store, base, root }) => {
  const upstream = await port(),
    outside = await port(),
    origin = 'https://127.0.0.1:' + outside;
  const cert = join(root, 'cert.pem'),
    key = join(root, 'key.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
    ],
    { stdio: 'pipe' }
  );
  const mac = spawn(process.execPath, ['scripts/relay-origin.js'], {
    env: {
      ...process.env,
      REPLICA_DATA: root,
      REPLICA_PUBLIC_ORIGIN: origin,
      REPLICA_RELAY_PORT: String(upstream),
      REPLICA_UPSTREAM: base,
    },
    stdio: 'ignore',
  });
  const exit = once(mac, 'exit'),
    front = publicRelay({
      origin,
      upstreamPort: upstream,
      tls: { key: await readFile(key), cert: await readFile(cert) },
    });
  front.listen(outside, '127.0.0.1');
  await once(front, 'listening');
  try {
    await until(async () => {
      try {
        return (await fetch('http://127.0.0.1:' + upstream + '/api/m/v1/health')).ok;
      } catch {
        return false;
      }
    }, 'Mac 手机接口就绪');
    const js =
      "import assert from 'node:assert/strict';import {MobileClient} from './public/client.js';import {once} from 'node:events';const [origin]=process.argv.slice(1);let code='';for await(const chunk of process.stdin)code+=chunk;const client=new MobileClient(origin);await client.pair(code);assert.ok(Array.isArray((await client.call('sessions')).chats));assert.equal((await fetch(origin+'/m/panel/status')).status,403);const c=(await client.newSession()).id;await client.send(c,'relay-fixture',crypto.randomUUID());let matched=false;for(let i=0;i<120;i++){const page=await client.messages(c);if(page.messages.some(m=>m.text==='relay-fixture') && page.messages.some(m=>m.role==='assistant' && m.text)){matched=true;break;}await new Promise(r=>setTimeout(r,100));}assert.ok(matched,'确认原生用户消息与助手回复');";
    const child = spawn(process.execPath, ['--input-type=module', '-e', js, origin], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    const done = once(child, 'exit');
    let err = '';
    child.stderr.on('data', (v) => (err += v));
    child.stdin.end(store.invite());
    assert.equal((await done)[0], 0, err);
    console.log('PASS 自有 HTTPS 入口 → 回环中转 → 已固定身份的真实 DSH，配对、加密收发、管理页隔离');
  } finally {
    mac.kill();
    await exit;
    front.closeAllConnections();
    await new Promise((r) => front.close(r));
  }
});
