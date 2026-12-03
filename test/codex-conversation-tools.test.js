import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { activityRow } from '../lib/codex/activity.js';
import { readCodexImage } from '../lib/codex/images.js';
import { codexQuestions } from '../lib/codex/questions.js';
import { sessionAction } from '../lib/codex/mobile-actions.js';
import { selectedSkills, threadTool } from '../lib/codex/thread-tools.js';
import { requireAccess } from '../lib/device-access.js';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3eQAAAAASUVORK5CYII=';
const input = { turnId: 't', itemId: 'i', generated: true };
test('generated output is bound to a native result; allow raster bytes and scoped generated files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'generated-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project'),
    dir = join(root, 'generated_images');
  await mkdir(cwd);
  await mkdir(dir);
  const item = { id: 'i', type: 'imageGeneration', result: png, status: 'completed' };
  const path = join(root, 'rollout.jsonl');
  const client = {
    call: async (method) =>
      method === 'thread/read' ? { thread: { id: 'n', path } } : { data: [{ turnId: 't', item }] },
  };

  assert.equal(activityRow(item, false, 'n', 't').sender, 'assistant');
  assert.equal((await readCodexImage(client, 'n', input, cwd, root)).data, png);
  delete item.result;
  item.fileId = 'native';
  item.savedPath = join(dir, 'p.png');
  await writeFile(item.savedPath, Buffer.from(png, 'base64'));
  assert.equal((await readCodexImage(client, 'n', input, cwd, root)).data, png);
  item.savedPath = join(root, 'outside.png');
  await writeFile(item.savedPath, Buffer.from(png, 'base64'));
  await assert.rejects(readCodexImage(client, 'n', input, cwd, root), { status: 404 });
  await writeFile(
    path,
    [
      { type: 'session_meta', payload: { id: 'n' } },
      { type: 'turn_context', payload: { turn_id: 't' } },
      { type: 'response_item', payload: { type: 'image_generation_call', id: 'i', result: png } },
    ]
      .map(JSON.stringify)
      .join('\n'),
  );
  assert.equal((await readCodexImage(client, 'n', input, cwd, root)).data, png);
  const row = activityRow({
    type: 'webSearch',
    id: 's',
    query: 'hello',
    results: [
      { url: 'javascript:void(0)' },
      { results: [{ url: 'https://example.org/', title: 'Primary', snippet: 'Result' }] },
    ],
  });
  assert.deepEqual(row.search.links, [
    { url: 'https://example.org/', title: 'Primary', snippet: 'Result' },
  ]);
});

test('MCP forms preserve booleans, integers, multiselect and skip, then close across owners', async () => {
  const q = codexQuestions({ resolve: async () => ({ native: 'n' }), notify: () => {} });
  const p = {
    threadId: 'n',
    turnId: 't',
    mode: 'form',
    serverName: 'fixture',
    message: 'Choices',
    requestedSchema: {
      type: 'object',
      required: ['enabled', 'qty'],
      properties: {
        enabled: { type: 'boolean' },
        qty: { type: 'integer', minimum: 1, maximum: 5 },
        colors: { type: 'array', items: { enum: ['blue', 'green'] } },
      },
    },
  };
  let answer;
  q.form(
    's',
    p,
    (r) => {
      answer = r;
      queueMicrotask(() => q.resolved('native-request'));
    },
    'native-request',
    'desktop',
  );
  const [{ id, form }] = await q.list('s', 'phone', 'full');
  assert.equal(form.fields.length, 3);
  await assert.rejects(
    q.respond('s', id, { action: 'accept', content: { enabled: false, qty: 9 } }, 'full'),
    { status: 400 },
  );
  await q.respond(
    's',
    id,
    { action: 'accept', content: { enabled: false, qty: 2, colors: ['blue'] } },
    'full',
  );
  assert.deepEqual(answer, {
    action: 'accept',
    content: { enabled: false, qty: 2, colors: ['blue'] },
    _meta: null,
  });
  assert.deepEqual(await q.list('s', 'phone', 'full'), []);
  q.form(
    's',
    p,
    (r) => {
      answer = r;
    },
    'local',
  );
  const [second] = await q.list('s', 'phone', 'full');
  await q.respond('s', second.id, { action: 'decline' }, 'full');
  assert.deepEqual(answer, { action: 'decline', content: null, _meta: null });
  q.form('s', { ...p, mode: 'openai/userVerification' }, () => {}, 'verify');
  assert.equal((await q.list('s', 'phone', 'full'))[0].form.desktop, true);
  q.resolved('verify');
  assert.deepEqual(await q.list('s', 'phone', 'full'), []);
});

test('terminal termination and skill inputs refer only to current native catalog entries', async () => {
  const calls = [];
  const client = {
    async call(method, body) {
      calls.push([method, body]);
      if (method === 'skills/list')
        return {
          data: [
            {
              cwd: '/project',
              skills: [{ enabled: true, name: 'one', path: '/project/.agents/skills/one/SKILL.md' }],
            },
          ],
        };
      if (method === 'thread/backgroundTerminals/list')
        return { data: [{ processId: 'p', itemId: 'i', command: 'sample', cwd: '/project' }] };
      return {};
    },
  };
  const c = { rpc: client, owner: (fn) => fn(client), threadId: 'n', cwd: '/project' };
  const { items } = await threadTool('codex/skills', {}, c);
  assert.equal(items[0].path, undefined);
  assert.equal((await selectedSkills(client, c.cwd, [items[0].key]))[0].type, 'skill');
  await assert.rejects(selectedSkills(client, '/other', [items[0].key]), { status: 409 });
  await assert.rejects(threadTool('codex/terminate', { processId: 'p', itemId: 'wrong' }, c), {
    status: 409,
  });
  await threadTool('codex/terminate', { processId: 'p', itemId: 'i' }, c);
  assert.deepEqual(calls.at(-1), [
    'thread/backgroundTerminals/terminate',
    { threadId: 'n', processId: 'p' },
  ]);
  for (const action of ['codex/terminate', 'codex/history-edit', 'codex/side-transfer', 'codex/section'])
    assert.throws(() => requireAccess('readonly', action), { status: 403 });
  await sessionAction('codex/review', { commit: 'a'.repeat(40) }, c);
  assert.equal(calls.at(-1)[1].target.type, 'commit');
  await sessionAction('codex/review', { instructions: '检查接口' }, c);
  assert.deepEqual(calls.at(-1)[1].target, { type: 'custom', instructions: '检查接口' });
});
