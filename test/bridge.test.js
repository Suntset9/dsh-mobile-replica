import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedCaps, bridgeProtocol, createBridge } from '../public/bridge.js';

function memoryStorage() {
  const map = new Map();
  return { get: (k) => map.get(k), set: (k, v) => map.set(k, v), delete: (k) => map.delete(k), keys: () => [...map.keys()], map };
}

function bridge(overrides = {}) {
  const cards = [];
  const storage = memoryStorage();
  const calls = [];
  const client = {
    async call(action, data) { calls.push({ action, data }); return { ok: true }; },
    async messages(session, { limit }) { calls.push({ session, limit }); return { messages: [{ role: 'user', text: 'hi', seq: 1 }], hasMore: true, busy: false }; },
  };
  const instance = createBridge({ slug: 'demo', version: '1.0.0',
    declared: ['storage', 'content.read', 'card.write', 'file.pick', 'file.save', 'host.data'],
    granted: [], device: 'dev-1', session: 's-1', client, storage, cards,
    pickFile: async () => ({ name: 'a.txt', bytes: 3, data: 'YWJj' }),
    saveFile: async ({ name, bytes }) => ({ saved: true, name }),
    ...overrides });
  return { instance, cards, storage, calls };
}

test('能力白名单：装完即有的给，需同意的要授权', () => {
  assert.deepEqual(allowedCaps(['storage', 'host.data', 'net.fetch'], []), ['storage']);
  assert.deepEqual(allowedCaps(['storage', 'host.data'], ['host.data']), ['storage', 'host.data']);
  assert.deepEqual(allowedCaps(['unknown.cap'], []), []);
});

test('ready 回上下文，request 走 dispatch', async () => {
  const { instance } = bridge();
  const ready = await instance.dispatch({ kind: 'ready' });
  assert.equal(ready.kind, 'ready');
  assert.equal(ready.context.protocol, bridgeProtocol);
  assert.equal(ready.context.slug, 'demo');
  assert.equal(ready.context.device, 'dev-1');
  assert.deepEqual(ready.context.capabilities, ['storage', 'content.read', 'card.write', 'file.pick', 'file.save']);

  const reply = await instance.dispatch({ kind: 'request', id: 7, cap: 'content.read', args: { limit: 5 } });
  assert.deepEqual(reply, { kind: 'reply', id: 7, ok: true,
    data: { session: 's-1', messages: [{ role: 'user', text: 'hi', seq: 1 }], hasMore: true, busy: false } });
});

test('storage 按 slug 隔离，并且只认自己的键', async () => {
  const one = bridge();
  const two = bridge({ slug: 'other' });
  await one.instance.dispatch({ kind: 'request', id: 1, cap: 'storage', args: { op: 'set', key: 'k', value: 'v1' } });
  await two.instance.dispatch({ kind: 'request', id: 1, cap: 'storage', args: { op: 'set', key: 'k', value: 'v2' } });
  const got = await one.instance.dispatch({ kind: 'request', id: 2, cap: 'storage', args: { op: 'get', key: 'k' } });
  assert.equal(got.data.value, 'v1');
  const keys = await one.instance.dispatch({ kind: 'request', id: 3, cap: 'storage', args: { op: 'keys' } });
  assert.deepEqual(keys.data.keys, ['k']);
  const removed = await one.instance.dispatch({ kind: 'request', id: 4, cap: 'storage', args: { op: 'remove', key: 'k' } });
  assert.deepEqual(removed.data, { removed: true });
});

test('未授权的能力被拒，且错误码可识别', async () => {
  const { instance } = bridge();
  const denied = await instance.dispatch({ kind: 'request', id: 1, cap: 'host.data', args: {} });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'capability-not-granted');
  const granted = bridge({ granted: ['host.data'] });
  const answer = await granted.instance.dispatch({ kind: 'request', id: 2, cap: 'host.data', args: {operation:'models'} });
  assert.equal(answer.ok,true);
  assert.deepEqual(granted.calls[0],{action:'ext/invoke',data:{slug:'demo',session:'s-1',cap:'host.data',args:{operation:'models'}}});
  const unknown = await instance.dispatch({ kind: 'request', id: 3, cap: 'root.shell', args: {} });
  assert.equal(unknown.error.code, 'capability-not-granted');
});

test('card.write / file.pick / file.save', async () => {
  const { instance, cards } = bridge();
  const card = await instance.dispatch({ kind: 'request', id: 1, cap: 'card.write', args: { title: '标题', text: '正文' } });
  assert.equal(card.ok, true);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, '标题');
  const empty = await instance.dispatch({ kind: 'request', id: 2, cap: 'card.write', args: {} });
  assert.equal(empty.error.code, 'bad-request');

  const picked = await instance.dispatch({ kind: 'request', id: 3, cap: 'file.pick', args: { accept: '.txt' } });
  assert.deepEqual(picked.data, { name: 'a.txt', bytes: 3, data: 'YWJj' });

  const saved = await instance.dispatch({ kind: 'request', id: 4, cap: 'file.save', args: { name: 'a.txt', data: 'YWJj' } });
  assert.equal(saved.ok, true);
  const bad = await instance.dispatch({ kind: 'request', id: 5, cap: 'file.save', args: { name: 'a.txt' } });
  assert.equal(bad.error.code, 'bad-request');
});

test('未知消息与关闭', async () => {
  const { instance } = bridge();
  const odd = await instance.dispatch({ kind: 'what' });
  assert.equal(odd.kind, 'reply');
  assert.equal(odd.error.code, 'bad-request');
  assert.equal((await instance.dispatch({ kind: 'close' })).kind, 'closed');
  assert.equal((await instance.dispatch(null)).error.code, 'bad-request');
});
