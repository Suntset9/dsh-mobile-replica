import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { withPhoneHost, until } from './phone-host-fixture.js';
import { MobileClient } from '../public/client.js';

await withPhoneHost(async ({ client, store, base, a, b, root, model }) => {
  const call = (action, data) => client.call(action, data);
  const c = (await client.newSession(a)).id;
  assert.ok(!(await call('sessions')).chats.some((x) => x.id === c));
  await client.send(c, '测试手机补全与存档', crypto.randomUUID());
  const answer = await until(
    async () => (await client.messages(c)).messages.find((m) => m.role === 'assistant' && m.text),
    '助手回复'
  );
  await client.rename(c, '补全候选');
  await writeFile(join(a, 'mobile-reference.txt'), 'reference');
  await writeFile(join(b, 'other-workspace.txt'), 'other');
  const ref = await call('references/search', { workspace: a, query: 'mobile-reference' });
  assert.ok(ref.files.some((i) => i.label === 'mobile-reference.txt'));
  assert.ok(!(await call('references/search', { workspace: b, query: 'mobile-reference' })).files.length);
  console.log('PASS 空会话隐藏、首次发送、工作区文件补全');
  const x = await call('references/search', { workspace: a, query: '补全候选' });
  assert.ok(x.sessions.some((r) => r.insert.includes('dsh-session:')));
  await call('device/restrict',{tier:'standard'});
  await assert.rejects(call('session/save-reply', { session: c, seq: answer.seq, path: '答复.md' }), /权限/);
  store.setTier(client.device.id, 'full');
  await call('session/save-reply', { session: c, seq: answer.seq, path: '答复.md', workspace: a });
  assert.equal(await readFile(join(a, '答复.md'), 'utf8'), answer.text);
  await assert.rejects(
    call('session/save-reply', { session: c, seq: answer.seq, path: '答复.md', workspace: a }),
    /同名/
  );
  const second = new MobileClient(base);
  await second.pair(store.invite());
  await second.call('device/restrict',{tier:'standard'});
  const archive = await call('session/export-start', { session: c });
  try {
    await assert.rejects(second.call('session/export-chunk', { id: archive.id, offset: 0 }), /过期/);
    let chunks = [],
      total = 0;
    while (total < archive.bytes) {
      const r = await call('session/export-chunk', { id: archive.id, offset: total });
      const bytes = Buffer.from(r.data, 'base64');
      chunks.push(bytes);
      total += bytes.length;
    }
    const zip = join(root, 'test.zip');
    await writeFile(zip, Buffer.concat(chunks));
    const log = execFileSync('unzip', ['-p', zip, 'session*.jsonl'], { encoding: 'utf8' });
    assert.ok(log.includes('测试手机补全与存档'));
  } finally {
    await call('session/export-finish', { id: archive.id });
  }
  console.log('PASS 会话规范引用、单条回复保存、导出原生 ZIP 与设备隔离');
  const activity = await call('session/activity', { session: c });
  assert.ok(Array.isArray(activity.jobs) && Array.isArray(activity.runs));
  await assert.rejects(call('session/job-cancel', { id: 'absent', session: c }));
  const report = await call('usage/overview', { days: 1 });
  assert.ok(report.turns >= 1);
  const prefs = await call('preferences/list');
  assert.equal(typeof prefs.narration, 'boolean');
  const size = prefs.items.find((p) => p.ns === 'ui-theme' && p.key === 'fontSize');
  assert.equal(size.kind, 'number');
  assert.deepEqual([size.min, size.max, size.step], [10, 22, 1]);
  const font = { ns: size.ns, key: size.key, revision: size.revision };
  const nextSize = size.current === 16 ? 15 : 16;
  await assert.rejects(call('preferences/set', { ...font, value: size.max + 1 }), { status: 400 });
  await assert.rejects(call('preferences/set', { ...font, value: 15.5 }), { status: 400 });
  await call('preferences/set', { ...font, value: nextSize });
  const after = (await call('preferences/list')).items.find((p) => p.ns === size.ns && p.key === size.key);
  assert.equal(after.current, nextSize);
  await assert.rejects(call('preferences/set', { ...font, value: size.current }), { status: 409 });
  await call('preferences/set', { ...font, revision: after.revision, value: size.current });
  assert.ok(
    prefs.items.some(
      (p) => p.ns === 'ui-conversation' && p.key === 'busyEnter' && p.choices.includes('queue')
    )
  );
  assert.ok(prefs.items.some((p) => p.ns === 'agent-loop' && p.key === 'maxParallelToolCalls'));
  console.log('PASS 真实宿主的数值和枚举偏好、范围步长与修订冲突');
  await call('preferences/narration', { enabled: true });
  assert.equal((await call('preferences/list')).narration, true);
  await call('preferences/narration', { enabled: false });
  const r = await call('model/request', {
    provider: 'fixture-vision',
    model: 'fixture-vision',
    text: '单独回复',
  });
  assert.ok(r.text);
  assert.ok(!JSON.stringify(model.prompts.at(-1)).includes('测试手机补全与存档'));
  const latest = (await client.messages(c)).messages.map(row => [row.seq,row.text]);
  const side = await call('model/request', { provider:'fixture-vision', model:'fixture-vision',
    session:c, text:'带最近会话的单独问题' });
  assert.ok(side.text);
  const request = JSON.stringify(model.prompts.at(-1));
  assert.ok(request.includes('测试手机补全与存档') && request.includes('带最近会话的单独问题'));
  assert.deepEqual((await client.messages(c)).messages.map(row => [row.seq,row.text]),latest);
  const credential = 'REPLICA_TEST_HOST_REFERENCE', value = 'fixture-' + crypto.randomUUID();
  await assert.rejects(second.call('credentials/describe',{refs:[credential]}),{status:403});
  assert.ok((await call('credentials/describe')).items.some(item => item.ref === 'DEEPSEEK_API_KEY'));
  const saved = await call('credentials/set',{ref:credential,value,confirm:true});
  assert.ok(saved.configured && !JSON.stringify(saved).includes(value));
  const status = await call('credentials/describe',{refs:[credential]});
  assert.equal(status.items[0].configured,true);
  assert.ok(!JSON.stringify(status).includes(value));
  await assert.rejects(call('credentials/unset',{ref:credential}),{status:400});
  assert.equal((await call('credentials/unset',{ref:credential,confirm:true})).configured,false);
  console.log('PASS 同一宿主的独立提问和带正文旁问、原会话不追加、凭据状态与写入权限');
  console.log('PASS 独立模型请求、运行状态、跨会话用量与播报设置');
  await call('writes/set', { workspace: a, paused: true });
  await assert.rejects(call('file/create', { workspace: a, name: 'blocked.txt' }), /暂停/);
  await call('writes/set', { workspace: a, paused: false });
  await call('skill/save', {
    workspace: a,
    name: 'phone-demo',
    revision: null,
    markdown: '---\nname: phone-demo\ndescription: demo\n---\ntext',
  });
  const sk = await call('skill/document', { workspace: a, name: 'phone-demo' });
  await call('skill/remove', { workspace: a, name: 'phone-demo', revision: sk.revision });
  const trash = await call('skill/trash', { workspace: a });
  assert.equal(trash.items[0].name, 'phone-demo');
  await call('skill/restore', { workspace: a, id: trash.items[0].id });
  assert.equal((await call('skill/document', { workspace: a, name: 'phone-demo' })).revision, sk.revision);
  await client.archive(c, true);
  const ap = await call('archive/preview');
  await call('archive/clear', { revision: ap.revision, confirm: true });
  assert.ok(!(await call('sessions')).chats.some((s) => s.id === c));
  await call('archive/undo', { revision: ap.revision, confirm: true });
  assert.ok((await call('sessions')).chats.some((s) => s.id === c));
  assert.equal((await call('inbox/list')).total, 0);
  const me = (await call('devices/list')).items.find((d) => d.self);
  assert.equal(me.id, client.device.id);
  await call('devices/revoke', { id: second.device.id, confirm: true });
  await assert.rejects(second.call('sessions'));
  await assert.rejects(call('devices/revoke', { id: me.id, confirm: true }));
  assert.equal((await call('release/status')).version, JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version);
  console.log('PASS 项目写入暂停、技能回收恢复、归档收起恢复、设备逐台撤销');
});
