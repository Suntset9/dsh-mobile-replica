import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createStore } from '../lib/store.js';
import { createGateway } from '../lib/gateway.js';
import { MobileClient } from '../public/client.js';
import { associated, openBox, seal } from '../public/protocol.js';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'replica-test-'));
  const store = await createStore(root);
  const sent = [];
  const host = { async create() { return 'session-' + crypto.randomUUID(); },
    async send(session, text, messageId) { sent.push({ session, text, messageId }); } };
  const gateway = createGateway(store, host);
  const server = createServer(gateway.handle);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    gateway.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  return { root, store, url, sent, client: new MobileClient(url) };
}
test('设备信任绑定、过期码、并发消费和持久身份', async t => {
  const { root, store, url, client } = await setup(t);
  const pin = store.invite();
  await assert.rejects(client.pair((pin[0] === 'A' ? 'B' : 'A') + pin.slice(1)), /身份不符/);
  await assert.rejects(client.pair(store.invite(-1000)), { status: 401 });
  const racers = [new MobileClient(url), new MobileClient(url)];
  const results = await Promise.allSettled(racers.map(c => c.pair(pin)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const device = results.find(r => r.status === 'fulfilled').value;
  assert.equal(device.keys.up.extractable, false);
  assert.equal(store.devices().length, 1);
  const reopened = await createStore(root);
  assert.equal(reopened.hostId, store.hostId);
  await client.resume(device);
  assert.deepEqual(await client.call('sessions'), { chats: [] });
  store.revoke(device.id);
  await assert.rejects(client.call('create'), { status: 401 });
});
test('篡改、换路径、重放，以及未配对设备均无法读会话', async t => {
  const { store, url, client } = await setup(t);
  await client.pair(store.invite());
  const { epoch } = client.info;
  const id = crypto.randomUUID();
  const box = await seal(client.device.keys.up, associated(epoch, 'POST', 'sessions', id, 'request'), { time: Date.now() });
  const packet = { id, epoch, device: client.device.id, box };
  const send = (route, p) => fetch(url + '/api/m/v1/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
  assert.equal((await send('create', packet)).status, 401);
  const corrupt = structuredClone(packet);
  corrupt.box.data = (box.data[0] === 'A' ? 'B' : 'A') + box.data.slice(1);
  assert.equal((await send('sessions', corrupt)).status, 401);
  assert.equal((await send('sessions', { ...packet, device: 'a'.repeat(64) })).status, 401);
  const valid = await send('sessions', packet);
  assert.equal(valid.status, 200);
  const reply = await valid.json();
  assert(!JSON.stringify(reply).includes('chats'));
  assert.deepEqual(await openBox(client.device.keys.down, associated(epoch, 'POST', 'sessions', id, 0), reply), { chats: [] });
  assert.equal((await send('sessions', packet)).status, 409);
});
test('网关没见过的桌面会话也能直接发，同编号同正文只提交一次，冲突正文拒绝', async t => {
  const { store, client, sent } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.call('create');
  const m = { session: chat.id, text: '测试正文', messageId: crypto.randomUUID() };
  // 用户在 Mac 上直接开的会话：网关没有它的元数据，但不能因此拒绝 ——
  // 手机要能接着这些会话说话，元数据按需补一条。
  const desktop = { session: 'session-desktop-side', text: '桌面会话里的消息', messageId: crypto.randomUUID() };
  await client.call('send', desktop);
  assert.ok(store.chats().some(c => c.id === desktop.session), '按需登记的元数据应该落盘');
  await assert.rejects(client.call('send', { ...m, text: ' ' }), { status: 400 });
  await Promise.all([client.call('send', m), client.call('send', m)]);
  await client.call('send', m);
  await assert.rejects(client.call('send', { ...m, text: '另一条' }), { status: 409 });
  assert.deepEqual(sent, [desktop, m]);
});
