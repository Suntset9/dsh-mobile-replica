import test from 'node:test';
import assert from 'node:assert/strict';
import { createApprovals } from '../lib/approvals.js';

test('手机先答只撤下同一张桌面卡，另一个会话不能代答', async () => {
  const request = { toolName: 'example', sessionId: 'a', callId: 'one' };
  const forwarded = new Map([[1, { source: { request } }], [2, { source: { request: {} } }]]);
  const cancelled = [];
  const a = createApprovals({ typertGateway: { pendingRemoteEvents: forwarded, cancelRemoteEvent: item => cancelled.push(item) } });
  a.list('a', 'phone');
  const desk = Promise.withResolvers();
  const pending = a.hold(request, () => desk.promise);
  const [card] = a.list('a', 'phone');
  assert.deepEqual(a.list('b', 'other'), []);
  assert.throws(() => a.respond(card.id, 'allowed-once', 'b'), { status: 409 });
  a.respond(card.id, 'rejected', 'a');
  assert.equal(await pending, 'rejected');
  assert.deepEqual(cancelled, [forwarded.get(1)]);
  assert.throws(() => a.respond(card.id, 'allowed-once', 'a'), { status: 409 });
  desk.resolve('allowed-once');
});
test('桌面先答或宿主取消，手机卡随即失效', async () => {
  const a = createApprovals();
  const desk = Promise.withResolvers();
  const pending = a.hold({ sessionId: 'a' }, () => desk.promise);
  const [card] = a.list('a', 'p');
  desk.resolve('allowed-once'); assert.equal(await pending, 'allowed-once');
  assert.throws(() => a.respond(card.id, 'rejected', 'a'), { status: 409 });
  const controller = new AbortController();
  const abort = a.hold({ sessionId: 'a', signal: controller.signal }, () => new Promise(() => {}));
  controller.abort(); assert.equal(await abort, 'cancelled'); assert.deepEqual(a.list('a', 'p'), []);
});
test('隔离宿主无桌面答题器时，仅有读者的会话可在手机完成', async () => {
  const a = createApprovals();
  assert.equal(await a.hold({ sessionId: 'a' }, () => 'unavailable'), 'unavailable');
  a.list('a', 'p');
  const pending = a.hold({ sessionId: 'a' }, () => 'unavailable');
  await new Promise(resolve => setImmediate(resolve));
  const [card] = a.list('a', 'p'); a.respond(card.id, 'allowed-once', 'a');
  assert.equal(await pending, 'allowed-once'); a.close();
});
