import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/store.js';
import { relocate } from '../lib/relocate.js';
import { stateRoot, workspaceRoot } from '../lib/paths.js';
import { newIdentity, publicText } from '../public/protocol.js';

async function scenario(t) {
  const root = await mkdtemp(join(tmpdir(), 'replica-relocate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = await createStore(root);
  legacy.addChat('session-legacy');
  legacy.title('session-legacy', '迁移前的对话');
  const ticket = legacy.invite();
  const deviceId = legacy.enroll(ticket.slice(ticket.indexOf('.') + 1),
    await publicText((await newIdentity()).publicKey), 'iPhone');
  // 显式指定 home，避免继承本机导出的 DSH_HOME（否则测试会写进真实用户目录）。
  return { root, home: join(root, 'home'), legacy, deviceId };
}

test('只复制 DSH_HOME 会丢设备身份与会话（旧布局的真实缺陷）', async t => {
  const { root, home, legacy } = await scenario(t);
  assert.equal(existsSync(join(home, 'storages', 'mobile-replica', 'identity.json')), false);
  // 新机器上只有 home：网关会重新生成身份 → 指纹变了、设备全部要重配、会话一条不剩。
  const copied = await createStore(stateRoot(home), { workspace: workspaceRoot(home) });
  assert.notEqual(copied.hostId, legacy.hostId);
  assert.equal(copied.devices().length, 0);
  assert.deepEqual(copied.chats(), []);
  assert.equal(existsSync(join(root, 'identity.json')), true);
});

test('relocate 把身份、设备、对话、工作区搬进 DSH_HOME', async t => {
  const { root, home, legacy, deviceId } = await scenario(t);
  legacy.reserveSend('session-legacy', crypto.randomUUID(), '迁移前的正文');
  assert.deepEqual(relocate(root, home).sort(),
    ['chats', 'devices', 'identity.json', 'invites', 'sends', 'workspace']);

  const moved = await createStore(stateRoot(home), { workspace: workspaceRoot(home) });
  assert.equal(moved.hostId, legacy.hostId);
  assert.equal(moved.devices().length, 1);
  assert.equal(moved.device(deviceId).name, 'iPhone');
  assert.deepEqual(moved.chats().map(c => c.id), ['session-legacy']);
  assert.equal(moved.chats()[0].title, '迁移前的对话');
  assert.equal(moved.workspace, workspaceRoot(home));
  assert.equal(existsSync(workspaceRoot(home)), true);
  for (const name of ['identity.json', 'devices', 'chats', 'sends', 'workspace']) {
    assert.equal(existsSync(join(root, name)), false, name + ' 应已离开旧位置');
  }
  // 幂等：第二次什么都不搬，也不再动新数据。
  assert.deepEqual(relocate(root, home), []);
  assert.equal((await createStore(stateRoot(home), { workspace: workspaceRoot(home) })).hostId, legacy.hostId);
});

test('新位置已有同名数据时逐项跳过，绝不覆盖', async t => {
  const { root, home, legacy } = await scenario(t);
  const fresh = await createStore(stateRoot(home), { workspace: workspaceRoot(home) });
  const before = fresh.hostId;
  const moved = relocate(root, home);
  assert(!moved.includes('identity.json'));
  assert.equal((await createStore(stateRoot(home), { workspace: workspaceRoot(home) })).hostId, before);
  assert.equal(existsSync(join(root, 'identity.json')), true, '旧身份留在原处待人工处理');
  assert.notEqual(before, legacy.hostId);
});
