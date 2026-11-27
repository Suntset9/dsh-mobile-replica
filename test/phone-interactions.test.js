import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFiles } from '../lib/files.js';
import { createQuestions } from '../lib/questions.js';
import { HistoryWindow } from '../public/history.js';

const request = signal => ({ agent: { session: { id: 'chat-A' } }, signal, questions: [
  { id: 'q', question: '选择', options: [{ label: 'A' }, { label: 'B' }] },
] });
const answers = [{ id: 'q', selected: ['A'] }];

test('手机和桌面共同处理原生提问，首个答案生效，其他会话不能作答', async t => {
  const forwarded = new Map(), cancelled = [];
  const bridge = createQuestions({ typertGateway: { pendingRemoteEvents: forwarded, cancelRemoteEvent: e => cancelled.push(e) } });
  t.after(() => bridge.close());
  const ask = request(new AbortController().signal), desktop = Promise.withResolvers();
  const waiting = bridge.hold(ask, () => desktop.promise);
  forwarded.set(1, { source: { request: ask } }); forwarded.set(2, { source: { request: {} } });
  const [{ id }] = bridge.list('chat-A', 'phone');
  assert.deepEqual(bridge.list('chat-B', 'other'), []);
  assert.throws(() => bridge.respond('chat-B', id, answers), { status: 409 });
  assert.throws(() => bridge.respond('chat-A', id, [{ id: 'q', selected: ['C'] }]), { status: 400 });
  bridge.respond('chat-A', id, answers);
  assert.deepEqual(await waiting, { answers });
  assert.deepEqual(cancelled, [forwarded.get(1)]);
  desktop.resolve({ answers: [] });
  assert.throws(() => bridge.respond('chat-A', id, answers), { status: 409 });
  const second = bridge.hold(ask, () => ({ answers }));
  const [card] = bridge.list('chat-A', 'phone');
  assert.deepEqual(await second, { answers });
  assert.throws(() => bridge.respond('chat-A', card.id, answers), { status: 409 });
});

test('宿主取消、无手机的回退和超时后由宿主继续收答案', async t => {
  const agent = {}, calls = [];
  const service = {
    continued: () => [{ callId: 'late', questions: request().questions }],
    answer: (...args) => { calls.push(args); return true; },
  };
  const bridge = createQuestions({ get: name => name === 'agents' ? { get: id => id === 'late-session' ? agent : null } : service });
  t.after(() => bridge.close());
  const none = () => { throw Object.assign(new Error('no answerer'), { code: 'NO_PROVIDER' }); };
  await assert.rejects(bridge.hold(request(), none), { code: 'NO_PROVIDER' });
  const controller = new AbortController();
  bridge.list('chat-A', 'phone');
  const waiting = bridge.hold(request(controller.signal), none);
  controller.abort(new Error('stopped'));
  await assert.rejects(waiting, /stopped/);
  assert.equal(bridge.list('chat-A', 'phone').length, 0);
  const [card] = bridge.list('late-session', 'phone');
  assert.ok(bridge.respond('late-session', card.id, answers).accepted);
  assert.deepEqual(calls, [[agent, 'late', { answers }]]);
});

test('历史跨页保留同一事件的全部行、实时新消息和重连后的缺口', () => {
  const view = new HistoryWindow();
  const rows = Array.from({ length: 355 }, (_, seq) => ({ seq, role: 'user', text: String(seq) }));
  const img = { seq: 144, role: 'image', attachmentId: 'same' };
  rows.splice(145, 0, img, img);
  function page(start, end, through = end) {
    return { beforeSeq: start, cursor: through, hasMore: start > 0, messages: rows.filter(r => r.seq >= start && r.seq <= end) };
  }
  view.addPage(page(130, 209));
  view.addPage(page(70, 129, 209), 130);
  view.addPage(page(275, 354));
  assert.deepEqual(view.older, { beforeSeq: 275, throughSeq: 354 });
  view.addPage(page(205, 274, 354), 275);
  assert.deepEqual(view.older, { beforeSeq: 70, throughSeq: 209 });
  view.addPage(page(10, 69, 209), 70);
  const newer = { seq: 355, role: 'assistant', text: 'live', part: 0 };
  assert.ok(view.addLive(newer)); assert.equal(view.addLive(newer), false);
  view.addPage(page(0, 9, 209), 10);
  view.addPage(page(276, 354));
  assert.equal(view.older, null); assert.deepEqual(view.rows, [...rows, newer]);
});

test('上传绑定所选工作区，重复分片和收口并发时只写一份', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'replica-upload-scope-')));
  const old = process.env.DSH_HOME; process.env.DSH_HOME = home;
  t.after(async () => { if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old; await rm(home, { recursive: true, force: true }); });
  const a = join(home, 'a'), b = join(home, 'b');
  for (const dir of [a, b, join(home, 'storages')]) await mkdir(dir);
  const registry = join(home, 'storages', 'workspace.json');
  await writeFile(registry, JSON.stringify({ tables: { workspaces: { a: { path: a }, b: { path: b } } } }), { flag: 'wx' });
  const files = createFiles({ workspaceRoot: a, stateRoot: join(home, 'state'), home }); t.after(() => files.close());
  const [jobA, jobB] = await Promise.all([a, b].map(workspace => files.begin({ workspace, name: 'same.txt', destPath: '.' })));
  const bytes = Buffer.from('分片'); const chunk = { uploadId: jobB.uploadId, index: 0, data: bytes.toString('base64') };
  await Promise.all([files.chunk(chunk), files.chunk(chunk)]);
  await files.finish(jobA);
  const result = await Promise.all([files.finish({ ...jobB, workspace: a }), files.finish(jobB)]);
  assert.deepEqual(result[0], result[1]); assert.deepEqual(await readFile(join(b, 'same.txt')), bytes);
  assert.equal((await stat(join(a, 'same.txt'))).size, 0);
  await symlink(a, join(b, 'other'), 'dir');
  await assert.rejects(files.list({ workspace: b, path: 'other' }), { status: 403 });
  const pending = await files.begin({ workspace: b, name: 'removed.txt' });
  await writeFile(registry, JSON.stringify({ tables: { workspaces: {} } }));
  await assert.rejects(files.finish(pending), { status: 403 });
  await assert.rejects(stat(join(b, 'removed.txt')), { code: 'ENOENT' });
});
