import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { withPhoneHost, until } from './phone-host-fixture.js';

await withPhoneHost(
  async ({ client, store, a, b }) => {
    const selectedModel = { provider: 'fixture-vision', model: 'fixture-vision' };
    const state = (session) => client.call('session/modes', session ? { session } : {});
    assert.equal((await state()).canManage, true);
    await client.call('device/restrict',{tier:'standard'});
    const list = await state();
    assert.ok(list.agents.some((p) => p.id === 'minimal'));
    for (const id of ['read-only', 'workspace-write', 'danger-full-access'])
      assert.ok(list.permissions.some((p) => p.id === id));
    assert.equal(list.canManage, false);
    await assert.rejects(client.newSession(a, crypto.randomUUID(), { agentPreset: 'minimal' }), {
      status: 403,
    });
    await assert.rejects(
      client.call('permission/default', { id: 'workspace-write', expected: list.permissionDefault }),
      { status: 403 }
    );
    const standard = await client.newSession(b);
    await assert.rejects(
      client.call('command/run', { session: standard.id, line: '/permission workspace-write' }),
      { status: 403 }
    );
    await assert.rejects(client.send(standard.id, '/permission workspace-write', crypto.randomUUID()), {
      status: 403,
    });
    store.setTier(client.device.id, 'full');
    const key = crypto.randomUUID(),
      target = await client.newSession(a, key, { agentPreset: 'minimal' });
    assert.equal((await state(target.id)).agentCurrent, 'minimal');
    assert.equal((await state(target.id)).agentLocked, false);
    assert.equal((await state(standard.id)).agentCurrent, list.agentDefault);
    await client.send(target.id, '测试预设', crypto.randomUUID(), [], selectedModel);
    await until(
      async () => (await client.messages(target.id)).messages.some((m) => m.role === 'assistant'),
      '预设首轮回复'
    );
    assert.equal((await state(target.id)).agentLocked, true);
    await assert.rejects(client.call('preset/select', { session: target.id, id: 'standard' }), {
      status: 409,
    });
    assert.equal((await client.newSession(a, key, { agentPreset: 'minimal' })).id, target.id);
    await assert.rejects(client.newSession(a, key, { agentPreset: 'standard' }), { status: 409 });
    assert.equal((await state()).agentDefault, list.agentDefault);
    console.log('PASS 首发前选预设、首轮后锁定、仅当前会话、生效后重试以及设备权限');
    if (list.permissionRuntime !== 'verified') {
      console.log('宿主权限检查', list.permissionRuntime);
      if (process.env.REPLICA_EXPECT_VERIFIED === '1') throw new Error('隔离参考宿主未被识别');
      await assert.rejects(client.newSession(a, crypto.randomUUID(), { permissionPreset: 'read-only' }), {
        status: 409,
      });
      await assert.rejects(client.call('permission/select', { session: target.id, id: 'read-only' }), {
        status: 409,
      });
      await assert.rejects(
        client.call('permission/default', { id: 'read-only', expected: list.permissionDefault }),
        { status: 409 }
      );
      assert.equal((await state()).permissionDefault, list.permissionDefault);
      console.log('PASS 权限保护不可验证时只读展示，草稿、当前会话与全局设置均阻止变更');
      return;
    }
    const setup = { agentPreset: 'standard', permissionPreset: 'read-only' },
      draft = crypto.randomUUID();
    const c = await client.newSession(a, draft, setup);
    assert.equal((await state(c.id)).permissionCurrent, 'read-only');
    assert.equal((await state(standard.id)).permissionCurrent, list.permissionDefault);
    const send = async (word) => {
      await client.send(c.id, word, crypto.randomUUID(), [], selectedModel);
      await until(
        async () =>
          (await client.messages(c.id)).messages.some(
            (m) => m.role === 'assistant' && m.text === word + '完成'
          ),
        word + '的工具结果'
      );
    };
    await send('验证只读');
    await assert.rejects(stat(join(a, 'mode-check.txt')), { code: 'ENOENT' });
    await client.call('permission/select', { session: c.id, id: 'workspace-write', expected: 'read-only' });
    assert.equal((await state(c.id)).permissionCurrent, 'workspace-write');
    assert.equal((await client.newSession(a, draft, setup)).id, c.id);
    assert.equal((await state(c.id)).permissionCurrent, 'workspace-write');
    await send('验证写入');
    assert.equal(await readFile(join(a, 'mode-check.txt'), 'utf8'), '临时项目验收');
    await assert.rejects(
      client.call('permission/select', {
        session: c.id,
        id: 'danger-full-access',
        expected: 'workspace-write',
      }),
      { status: 400 }
    );
    await assert.rejects(
      client.call('permission/select', { session: c.id, id: 'read-only', expected: 'custom' }),
      { status: 409 }
    );
    const next = list.permissionDefault === 'read-only' ? 'workspace-write' : 'read-only';
    await client.call('permission/default', { id: next, expected: list.permissionDefault });
    const later = await client.newSession(b);
    assert.equal((await state(later.id)).permissionCurrent, next);
    assert.equal((await state(c.id)).permissionCurrent, 'workspace-write');
    await client.call('permission/default', { id: list.permissionDefault, expected: next, confirmed: true });
    console.log('PASS 真实宿主拒绝只读写入、允许工作区写入，设置按会话隔离，新默认只对新会话生效');
  },
  {
    respond(body) {
      const text = body.messages
        .flatMap((m) =>
          typeof m.content === 'string' ? [m.content] : (m.content || []).map((p) => p.text || '')
        )
        .filter((s) => s === '验证只读' || s === '验证写入')
        .at(-1);
      if (!text) return { text: '本地回复' };
      const last = body.messages.at(-1)?.content;
      if (Array.isArray(last) && last.some((p) => p.type === 'tool_result')) return { text: text + '完成' };
      return { tool: 'write', args: { file_path: 'mode-check.txt', content: '临时项目验收' } };
    },
  }
);
