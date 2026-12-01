import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// This runs against the encrypted production mobile API, an installed plugin and
// a private Codex profile. All mutations are confined to the test's temporary root.
export async function checkCodexCapabilities(phone, { root, cwd, chat, signal }) {
  const call = (action, data = {}) => phone.call(action, { session: chat.id, ...data });
  const waitUntil = async (test) => {
    for (;;) {
      const value = await test();
      if (value) return value;
      await delay(150, undefined, { signal });
    }
  };
  const query = '手机测试';
  const page = await call('session/search', { query });
  assert.ok(page.items.some((hit) => hit.sessionId === chat.id));
  const matches = await call('codex/occurrences', { query });
  assert.ok(matches.items.length);
  const match = matches.items[0];
  assert.equal((await call('codex/item', match)).text, query);
  const fork = await phone.fork(chat.id, undefined, match.turnId);
  const forkHistory = await phone.messages(fork.session);
  assert.deepEqual(
    forkHistory.messages.filter((row) => row.role === 'user').map((row) => row.text),
    [query]
  );
  assert.ok((await phone.messages(chat.id)).messages.filter((row) => row.role === 'user').length > 1);
  console.log('Encrypted search, native occurrence location and fork through a completed turn passed.');

  const contents = 'capability file reference';
  await writeFile(join(cwd, 'phone-reference.txt'), contents);
  assert.ok((await call('references/search', { workspace: cwd, query: 'phone-reference' })).files.length);
  assert.ok((await phone.listDir('.', cwd)).entries.some((e) => e.name === 'phone-reference.txt'));
  assert.equal(
    Buffer.from((await phone.readFile('phone-reference.txt', { workspace: cwd })).data, 'base64').toString(),
    contents
  );
  await assert.rejects(phone.readFile('../profile/config.toml', { workspace: cwd }), { status: 403 });
  const projectPath = join(root, 'editable-project');
  await mkdir(projectPath);
  const registered = await call('workspace/register', { path: projectPath });
  const projectId = registered.workspace.workspaceId;
  assert.equal((await call('workspace/register', { path: projectPath })).created, false);
  await call('workspace/rename', { workspaceId: projectId, title: '手机编辑的项目' });
  const sub = await call('workspace/create-directory', { path: projectPath, name: 'second' });
  const subPath = join(projectPath, 'second');
  assert.ok(sub);
  await call('codex/project-roots', { workspaceId: projectId, roots: [projectPath, subPath] });
  const projects = (await phone.workspaces()).items.filter((w) => w.nativeProject);
  assert.deepEqual(projects.find((p) => p.id === projectId).roots, [projectPath, subPath]);
  assert.equal(projects.find((p) => p.id === projectId).name, '手机编辑的项目');
  await call('workspace/reorder', {
    workspaceId: projectId,
    before: projects.find((p) => p.id !== projectId).id,
  });
  console.log(
    'Registered, renamed and reordered native projects, added roots, browsed and read scoped project files.'
  );

  const photo =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3eQAAAAASUVORK5CYII=';
  await phone.send(chat.id, '原生图片回环', crypto.randomUUID(), [{ mediaType: 'image/png', data: photo }]);
  const image = await waitUntil(async () => {
    const page = await phone.messages(chat.id);
    return !page.busy && page.messages.find((r) => r.text === '原生图片回环' && r.images?.length);
  });
  const result = await call('codex/image', {
    turnId: image.turnId,
    itemId: image.itemId,
    index: image.images[0].index,
  });
  assert.equal(result.mediaType, 'image/png');
  assert.equal(result.data, photo);
  const progress = await call('codex/progress');
  assert.ok(Array.isArray(progress.turns));
  await call('codex/mode', { mode: 'plan' });
  await call('codex/mode', { mode: 'default' });
  const objective = '回环测试目标';
  await call('goal/create', { objective, tokenBudget: 10000 });
  assert.equal((await call('goal/get')).goal.objective, objective);
  await call('goal/pause');
  assert.equal((await call('goal/get')).goal.status, 'paused');
  await call('goal/resume');
  await call('goal/edit', { objective: objective + '二' });
  await call('goal/complete');
  await call('goal/clear');
  assert.equal((await call('goal/get')).goal, null);
  console.log(
    'Native image bytes, progress, collaboration modes and goal lifecycle verified through the phone gateway.'
  );
  await promisify(execFile)('git', ['init', '--quiet', cwd]);
  const review = await call('codex/review');
  assert.ok(review.reviewThreadId && review.turn.id);
  await waitUntil(async () =>
    (await phone.messages(chat.id)).messages.some(
      (m) => m.turnId === review.turn.id && m.role === 'assistant' && m.text
    )
  );
  await call('codex/compact');
  await waitUntil(async () =>
    (await phone.messages(chat.id)).messages.some((m) => m.name === '整理上下文' && m.phase === 'end')
  );
  console.log('Native inline review and context compaction completed in the same mobile chat.');
}
