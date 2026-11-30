import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { withPhoneHost, until } from './phone-host-fixture.js';

await withPhoneHost(async ({ client, store, a, b, registry, model, root }) => {
  const key = crypto.randomUUID(),
    A = await client.newSession(a, key),
    B = await client.newSession(b);
  assert.equal(A.id, 'session-' + key);
  assert.equal((await client.newSession(a, key)).id, A.id);
  const call = (route, d = {}) => client.call(route, { session: A.id, ...d });
  const git = (...args) => execFileSync('git', args, { cwd: a, encoding: 'utf8' });
  const tempState = join(registry, '..', 'mobile-replica');
  const mode = await client.models(A.id);
  const group = mode.groups.find((g) => g.id === 'deepseek-official'),
    modelB = group.models.at(-1),
    select = { provider: group.id, model: modelB.id, reasoningEffort: 'low' };
  await client.selectModel(A.id, select);
  assert.deepEqual((await client.models(A.id)).current, select);
  assert.deepEqual((await client.models(B.id)).current, mode.default);
  await assert.rejects(client.selectModel(A.id, { ...select, reasoningEffort: 'impossible' }), {
    status: 400,
  });
  const messageId = crypto.randomUUID(),
    text = 'fixture-link-uniqueneedle';
  await client.send(A.id, text, messageId, [], select);
  await until(
    async () =>
      (await client.messages(A.id)).messages.some(
        (m) => m.role === 'assistant' && m.text.includes('fixture.png')
      ),
    'selected model answer'
  );
  assert.match(model.selections.at(-1).model, /pro/i);
  assert.equal((await client.models(A.id)).current.reasoningEffort, 'low');
  // Simulate a Mac crash after native admission but before its accepted receipt was written.
  const path = join(
    tempState,
    'sends',
    createHash('sha256')
      .update(A.id + ':' + messageId)
      .digest('hex') + '.json'
  );
  const receipt = JSON.parse(await readFile(path));
  await writeFile(path, JSON.stringify({ ...receipt, accepted: false }));
  assert.equal((await client.delivery(A.id, messageId)).state, 'accepted');
  await client.send(A.id, text, messageId, [], select);
  assert.equal(
    (await client.messages(A.id)).messages.filter((m) => m.role === 'user' && m.text === text).length,
    1
  );
  client.clockOffset += 180000;
  assert.ok((await client.messages(A.id)).messages.length);
  assert.ok(Math.abs(client.clockOffset)<3000);
  const k2 = crypto.randomUUID();
  store.reserveSend(A.id, k2, 'pending-before-dispatch', { mode: 'queue', images: [] });
  assert.equal((await client.delivery(A.id, k2)).state, 'unconfirmed');
  await client.send(A.id, 'pending-before-dispatch', k2);
  assert.equal((await client.delivery(A.id, k2)).state, 'accepted');
  assert.ok((await call('plugins/list')).entries.some((p) => p.moduleName.includes('replica')));
  assert.ok((await call('command/list')).items.some((c) => c.name === 'plan'));
  assert.ok((await call('preset/list')).presets.length);
  assert.ok((await call('channels/list')).items.length);
  assert.ok(Array.isArray((await call('market/list')).indexes));
  assert.ok(Array.isArray((await call('market/status')).bundles));
  assert.ok(Array.isArray((await call('subagent/list')).items));
  assert.ok(Array.isArray((await call('skill/list')).items));
  assert.ok(
    (await call('session/search', { query: 'uniqueneedle' })).items.some((i) => i.sessionId === A.id)
  );
  assert.ok((await call('session/sources')).items.some((m) => m.url === 'https://example.test/reference'));
  assert.ok((await call('session/artifacts')).items.some((m) => m.path === 'fixture.png'));
  assert.ok((await call('session/stats')).sessionStats.steps > 0);
  assert.ok((await call('session/insights')).items.some((m) => m.kind === 'turn/end'));
  // Real native tool call/result and a declared file reachable only inside this fixture workspace.
  await writeFile(join(a, 'fixture.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  await client.send(A.id, 'fixture-present', crypto.randomUUID());
  const step = await until(
    async () => (await call('session/insights')).items.find((x) => x.name === 'present'),
    'present tool'
  );
  await until(async () => (await call('session/step', { callId: step.callId })).end, 'native tool result');
  assert.match((await call('session/step', { callId: step.callId })).args, /fixture.png/);
  assert.ok((await call('session/artifacts')).items.some((f) => f.path.endsWith('/fixture.png')));
  assert.ok((await call('session/monitor')).items.some((i) => i.session === A.id));
  await client.approvals(A.id);
  await client.send(A.id, 'fixture-phone-approval', crypto.randomUUID());
  const card = await until(
    async () => (await client.approvals(A.id)).items[0],
    'native waterfall to paired phone'
  );
  assert.equal(card.tool, 'fixture_read');
  assert.deepEqual((await client.approvals(B.id)).items, []);
  await assert.rejects(client.respond(card.id, 'allowed-once', B.id), { status: 409 });
  await client.respond(card.id, 'rejected', A.id);
  assert.equal(
    await until(
      () => readFile(join(root, 'fixture-verdict'), 'utf8').catch(() => null),
      'native approval verdict'
    ),
    'rejected'
  );
  await assert.rejects(client.respond(card.id, 'allowed-once', A.id), { status: 409 });
  const at = Date.now();
  await call('session/read', { at });
  assert.equal((await client.call('sessions')).chats.find((c) => c.id === A.id).readAt, at);
  await mkdir(join(a, 'NewProject'));
  assert.equal((await call('device/access')).tier, 'full');
  await call('device/restrict', {tier:'standard'});
  await assert.rejects(call('workspace/register', { path: join(a, 'NewProject') }), { status: 403 });
  store.setTier(client.device.id, 'full');
  const config = await call('channels/config');
  const channel = {
    name: 'Local test',
    baseUrl: 'https://model.example.invalid/v1',
    protocol: 'openai-completions',
    models: ['fixture'],
    key: 'fixture-dummy-key',
  };
  const created = await call('channels/save', { ...channel, revision: config.revision });
  const saved = await call('channels/config');
  assert.ok(saved.items.some((c) => c.id === created.id));
  assert.doesNotMatch(JSON.stringify(saved), /fixture-dummy-key/);
  await assert.rejects(
    call('channels/save', {
      ...channel,
      id: created.id,
      key: '',
      baseUrl: 'https://other.example.invalid',
      revision: saved.revision,
    }),
    { status: 400 }
  );
  await call('channels/save', {
    ...channel,
    name: 'Edited',
    id: created.id,
    key: '',
    revision: saved.revision,
  });
  await call('channels/remove', { id: created.id, revision: (await call('channels/config')).revision });
  assert.deepEqual((await call('channels/config')).items, config.items);
  const registered = (await call('workspace/register', { path: join(a, 'NewProject') })).workspace
    .workspaceId;
  await call('workspace/rename', { workspaceId: registered, title: 'New name' });
  await call('workspace/reorder', { workspaceId: registered, before: 'alpha' });
  assert.equal((await client.workspaces()).items[0].id, registered);
  const later = await client.newSession(a);
  await call('workspace/session-order', { workspaceId: 'alpha', session: later.id, before: A.id });
  const order = (await client.workspaces()).items.find((i) => i.id === 'alpha').sessionIds;
  assert.ok(order.indexOf(later.id) < order.indexOf(A.id));
  await call('workspace/remove', { workspaceId: registered });
  await readdir(join(a, 'NewProject'));
  await call('file/create', { workspace: b, path: '.', name: 'sample.md', text: 'hello' });
  await call('file/rename', { workspace: b, path: 'sample.md', name: 'renamed.md' });
  assert.equal(await readFile(join(b, 'renamed.md'), 'utf8'), 'hello');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  await call('file/create', { workspace: a, path: '.', name: 'code.txt', text: 'one' });
  const g = (op, d = {}) => call('git/' + op, { workspace: a, ...d });
  await g('stage', { path: 'code.txt' });
  assert.match((await g('diff', { path: 'code.txt', staged: true })).text, /\+one/);
  await g('unstage', { path: 'code.txt' });
  await g('stage', { path: 'code.txt' });
  await g('commit', { message: 'fixture' });
  await g('branch', { branch: 'sample' });
  await g('switch', { branch: 'sample' });
  assert.equal((await g('status')).branch, 'sample');
  const remote = join(b, 'fixture.git');
  git('init', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  git('config', 'push.default', 'current');
  await g('push');
  assert.ok((await g('worktree', { branch: 'alternate' })).path);
  const name = 'fixture-skill',
    markdown = '---\nname: fixture-skill\ndescription: A local fixture skill\n---\nRead this fixture.';
  const skill = await call('skill/save', { workspace: a, name, markdown, revision: null });
  assert.equal((await call('skill/document', { workspace: a, name })).markdown, markdown);
  assert.ok((await call('skill/project', { workspace: a })).items.includes(name));
  await assert.rejects(call('skill/save', { workspace: a, name, markdown, revision: null }), { status: 409 });
  await call('skill/remove', { workspace: a, name, revision: skill.revision });
  await call('preset/select', { session: B.id, id: 'minimal' });
  await call('preset/default', { id: 'standard' });
  const goal = await call('goal/create', { objective: 'check' });
  const paused = await call('goal/pause', { ref: { id: goal.id, revision: goal.revision } });
  await call('goal/clear', { ref: { id: goal.id, revision: paused.revision } });
  const job = await call('task/create', {
    title: 'Job',
    prompt: 'manual-run',
    timing: { after_seconds: 18000 },
  });
  const updated = await call('task/update', { id: job.id, expected: job, change: { title: 'Edited' } });
  assert.equal(updated.updated, true);
  await call('task/pause', { id: job.id });
  assert.equal((await call('task/list')).items.find((t) => t.id === job.id).paused, true);
  await call('task/resume', { id: job.id });
  const requestId = crypto.randomUUID();
  await call('task/run', { id: job.id, requestId });
  await call('task/run', { id: job.id, requestId });
  assert.equal((await call('task/history', { id: job.id })).manual.length, 1);
  await call('task/remove', { id: job.id });
  await client.send(A.id, 'fixture-start-child', crypto.randomUUID());
  const child = await until(
    async () => (await call('subagent/list')).items.find((c) => c.mode === 'continuable'),
    'native child catalog'
  );
  await assert.rejects(
    call('subagent/prompt', {
      session: B.id,
      child: child.id,
      text: 'wrong parent',
      requestId: crypto.randomUUID(),
    }),
    { status: 404 }
  );
  await call('subagent/prompt', {
    child: child.id,
    text: 'fixture-child-followup',
    requestId: crypto.randomUUID(),
  });
  await until(
    () => model.prompts.some((messages) => JSON.stringify(messages).includes('fixture-child-followup')),
    'native child followup'
  );
  const childId = child.childSessionId || child.sessionId || child.id;
  const stopChild = new AbortController();
  const childStream = client.events(childId,stopChild.signal,A.id);
  try {
    const first = (await childStream.next()).value;
    assert.equal(first.type,'snapshot');
    assert.ok(first.messages.some(m => m.text?.includes('fixture-child-followup')));
  } finally { stopChild.abort(); await childStream.return(); }
  await call('subagent/interrupt', { child: child.id });
  await call('device/restrict', { tier: 'readonly' });
  await assert.rejects(call('git/stage', { workspace: a, path: 'code.txt' }), { status: 403 });
  await assert.rejects(call('device/restrict', { tier: 'full' }), { status: 403 });
  assert.ok((await g('status')).branch);
  console.log(
    '通过：会话模型与真实模型请求、崩溃回执、插件与宿主管理、历史与交付物、工作区与文件、Git 本地远端、目标、任务和权限'
  );
});
