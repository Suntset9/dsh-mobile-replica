import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { ComputerDirectory } from '../cloud/worker.js';
import {
  digestToken,
  encodeRecord,
  decodeRecord,
  directoryOrigin,
  directoryPath,
  invitation,
  parseInvitation,
} from '../public/computer-routes.js';
import { createGateway } from '../lib/gateway.js';
import { createStore } from '../lib/store.js';
import { openTunnelOrigin } from '../lib/tunnel-origin.js';
import { MobileClient } from '../public/client.js';
import { cloudPackage } from '../lib/quick-tunnel.js';
import {
  protocol,
  publicText,
  newIdentity,
  fingerprint,
  associated,
  openBox,
  packBox,
  seal,
} from '../public/protocol.js';

const random = () => randomBytes(32).toString('base64url');
async function memoryDirectory(owner) {
  const map = new Map();
  const storage = { get: (k) => map.get(k), put: (k, v) => map.set(k, v), transaction: (f) => f(storage) };
  return new ComputerDirectory({ storage }, { OWNER_SLOT: owner });
}
test('only enrolled computers publish encrypted routes and delegate enrollment', async () => {
  const writer = random(),
    child = random(),
    delegation = random(),
    stranger = random();
  const owner = await digestToken(writer),
    id = await digestToken(child),
    host = random(),
    reader = { id, key: random() };
  const directory = await memoryDirectory(owner);
  const fetch = (id, method, token, data, parent) =>
    directory.fetch(
      new Request(directoryOrigin + directoryPath + id, {
        method,
        headers: { Authorization: 'Bearer ' + token, ...(parent ? { 'X-Directory-Parent': parent } : {}) },
        body: data ? JSON.stringify(data) : undefined,
      })
    );
  const stamp = Date.now(),
    routes = [{ origin: 'https://new-machine.trycloudflare.com', name: '公网' }];
  const record = {
    ...(await encodeRecord(reader, host, routes, stamp)),
    delegateHash: await digestToken(delegation),
  };
  assert.equal((await fetch(id, 'PUT', child, record)).status, 403);
  assert.equal((await fetch(owner, 'PUT', writer, record)).status, 200);
  assert.equal((await fetch(id + '/allow', 'POST', stranger, null, owner)).status, 403);
  assert.equal((await fetch(id + '/allow', 'POST', delegation, null, owner)).status, 200);
  assert.equal((await fetch(id, 'PUT', child, record)).status, 200);
  assert.equal((await fetch(id, 'PUT', child, record)).status, 409);
  const wire = await (await fetch(id, 'GET')).json();
  assert.ok(!JSON.stringify(wire).includes('trycloudflare'));
  assert.deepEqual(await decodeRecord(reader, host, wire), routes);
  await assert.rejects(decodeRecord(reader, random(), wire));
  assert.equal((await fetch(id, 'PUT', stranger, record)).status, 403);
});
test('pairing accepts pinned host plus a strictly bounded Cloudflare address, keeps legacy tickets', () => {
  const ticket = random() + '.' + random();
  assert.equal(parseInvitation(ticket).origin, '');
  const code = invitation(ticket, 'https://office-a.trycloudflare.com');
  assert.equal(
    parseInvitation(directoryOrigin + '/m/#pair=' + code).origin,
    'https://office-a.trycloudflare.com'
  );
  assert.throws(() => parseInvitation(ticket + '.https://evil.example'));
  assert.throws(() => parseInvitation('https://foreign.example/m/#pair=' + code));
  assert.match(cloudPackage('win32', 'x64')[0], /windows-amd64.exe$/);
});
test('a rotated preferred route still verifies the original host key before reconnecting', async (t) => {
  const pub = await publicText((await newIdentity()).publicKey),
    host = await fingerprint(pub);
  const reader = { id: random(), key: random() },
    client = new MobileClient(directoryOrigin);
  const old = 'https://old-name.trycloudflare.com',
    fresh = 'https://new-name.trycloudflare.com';
  client.loadRoutes(host);
  client.device = { host, discovery: reader };
  client.entries = [{ name: '公网', origin: old }];
  client.preferred = old;
  const record = await encodeRecord(reader, host, [{ name: '公网', origin: fresh }], Date.now());
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    seen.push(url.href);
    if (url.pathname.startsWith(directoryPath)) return Response.json(record);
    if (url.origin === fresh)
      return Response.json({ protocol, publicKey: pub, epoch: 'new', serverTime: Date.now() });
    return new Response('', { status: 503 });
  });
  await client.resume(client.device);
  assert.equal(client.activeOrigin, fresh);
  assert.equal(client.preferred, fresh);
  assert.ok(!client.entries.some((e) => e.origin === old));
  assert.ok(seen.some((x) => x.startsWith(old)));
});
test('mobile-only tunnel carries separate authenticated event frames over WebSocket', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ws-'));
  const store = await createStore(root);
  const session = 'session-' + crypto.randomUUID();
  const host = {
    async *events() {
      yield { type: 'snapshot', text: '一' };
      yield { type: 'delta', text: '二' };
    },
  };
  const gw = createGateway(store, host),
    edge = await openTunnelOrigin(gw.handle);
  t.after(async () => {
    edge.close();
    gw.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + edge.port,
    client = new MobileClient(base);
  assert.equal((await fetch(base + '/m/panel/pair', { method: 'POST' })).status, 404);
  const allowed = await fetch(base + '/api/m/v1/info', { headers: { Origin: directoryOrigin } });
  assert.equal(allowed.headers.get('Access-Control-Allow-Origin'), directoryOrigin);
  assert.equal(
    (await fetch(base + '/api/m/v1/info', { headers: { Origin: 'https://foreign.invalid' } })).status,
    403
  );
  const device = await client.pair(store.invite());
  const id = crypto.randomUUID(),
    epoch = client.info.epoch,
    action = 'events/stream';
  const aad = (n) => associated(epoch, 'GET', action, id, n);
  const signed = await seal(device.keys.up, aad('request'), { session, time: Date.now() });
  const query = new URLSearchParams({ id, device: device.id, epoch, box: packBox(signed) });
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/m/v1/' + action + '?' + query, {
    origin: directoryOrigin,
  });
  const frames = await new Promise((resolve, reject) => {
    let buffer = '';
    const packets = [];
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('stream timeout'));
    }, 5000);
    ws.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    ws.on('message', (chunk) => {
      buffer += chunk.toString();
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line.startsWith('data: ')) packets.push(JSON.parse(line.slice(6)));
      }
      if (packets.length === 2) {
        clearTimeout(timer);
        resolve(packets);
      }
    });
  });
  const done = once(ws, 'close');
  ws.close();
  await done;
  assert.deepEqual(
    await Promise.all(frames.map((box, i) => openBox(device.keys.down, aad(i), box))).then((rows) =>
      rows.map((r) => r.text)
    ),
    ['一', '二']
  );
});
