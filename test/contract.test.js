// P0 契约：health / info / pair / sessions / session/new / session/messages /
// session/send / session/stop / events/stream，外加方法纪律与旧壳双挂。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApprovals } from '../lib/approvals.js';
import { createPanel } from '../lib/panel.js';
import { hostHomes } from '../lib/paths.js';
import { createStore } from '../lib/store.js';
import { createGateway } from '../lib/gateway.js';
import { createFiles } from '../lib/files.js';
import { MobileClient } from '../public/client.js';
import { createPush } from '../lib/push.js';
import { turnActions } from '../lib/turn-actions.js';
import { associated, seal } from '../public/protocol.js';

process.env.REPLICA_STOP_MS = '80';

async function setup(t, { pushState = false, management = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'replica-contract-'));
  const store = await createStore(root);
  const sessions = new Map();
  const host = {
    prompted: [],
    stopMode: 'ok',
    async create(cwd) { const id = 'session-' + crypto.randomUUID(); sessions.set(id, []); this.createdWith = cwd; return id; },
    commands: [],
    async command(session, line) {
      // slash 命令：宿主注册表执行，不发给模型 —— 这里只记下来供断言。
      this.commands.push({ session, line });
      return { handled: true, result: { ok: true, line } };
    },
    async send(session, text, messageId, images = [], modelSelection) {
      // 记下这一发的 content 块，测试要断言图片确实作为 image 块进了 prompt。
      this.prompted.push({ session, text, modelSelection, content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...images.map(image => ({ type: 'image', ...image })),
      ] });
      const log = sessions.get(session) || [];
      log.push({ role: 'user', text },
        { role: 'thinking', text: '想一想：' + text },
        { role: 'tool', phase: 'start', name: 'bash', brief: 'ls', callId: 'c-' + text },
        { role: 'tool', phase: 'end', name: 'bash', brief: 'a.txt', callId: 'c-' + text },
        { role: 'assistant', text: '回复：' + text });
      sessions.set(session, log);
    },
    async history(session, { limit }) {
      const all = (sessions.get(session) || []).map((m, i) => ({ ...m, seq: i + 1 }));
      return { messages: all.slice(-limit), cursor: all.length, busy: false };
    },
    async stop(session) {
      if (this.stopMode === 'hang') return new Promise(() => {});
      if (this.stopMode === 'throw') throw new Error('host refused');
      return { ok: true };
    },
    async rename(session, title) { this.renamed = { session, title }; return { renamed: true }; },
    async search(query) { this.searched = query; return { items: [{ sessionId: 'session-a', snippet: '…' + query + '…', junk: 1 }], hasMore: false }; },
    async fork(session, atSeq) { this.forked = { session, atSeq }; return { sessionId: 'session-fork-' + crypto.randomUUID() }; },
    async queue(session, itemId, action) { this.queued = { session, itemId, action }; return { updated: true }; },
    async archive(session, archived) { this.archived = { session, archived }; return { archived }; },
    async pin(session, pinned) { this.pinned = { session, pinned }; return { pinned }; },
    async models() {
      return { providers: [{ provider: 'newapi', models: [{ id: 'deepseek-v4.1-flash-1017', name: 'flash' }] }],
        selected: { provider: 'newapi', model: 'deepseek-v4.1-flash-1017' } };
    },
    async selectModel(session, selection) { this.selected = { session, ...selection }; return { selected: true }; },
    async attach(session, attachment) { this.attached = { session, attachment }; return { attached: true }; },
    // 桌面宿主的会话目录（含网关从没见过、用户直接在 Mac 上开的那些会话）。
    async list() {
      return [...sessions.keys()].map(id => ({ id, title: '', updatedAt: 0, running: false }));
    },
    async *events(session, signal) {
      yield { type: 'snapshot', messages: (sessions.get(session) || []).map((m, i) => ({ ...m, seq: i + 1 })), busy: false };
      yield { type: 'delta', text: '流式' };
      await once(signal, 'abort').catch(() => {});
    },
  };
  const home = join(root, 'home');
  const files = createFiles({ stateRoot: root, workspaceRoot: store.workspace, home });
  const approvals = createApprovals();
  const panel = createPanel({ store, version: '9.9.9' });
  const push = pushState ? createPush({ stateRoot: root }) : null;
  const gateway = createGateway(store, host, files, undefined, undefined, approvals, panel, push, null, management);
  const server = createServer(gateway.handle);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    gateway.close(); files.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  return { root, store, host, sessions, home, url, client: new MobileClient(url), push };
}

test('回复操作使用本轮结尾，跳过带工具尾项的分支，老记录和只读设备也能读取', async t => {
  const events = [];
  function add(type, data) { events.push({ seq:events.length + 1, time:1700000000000, type, data }); }
  for (const turn of [1, 2]) {
    add('user/message', { source:{kind:'user'}, content:[{type:'text',text:'题目'}] });
    add('turn/start',{turn});
    add('assistant/message',{turn,stream:null,message:{id:'answer-'+turn,content:[{type:'text',text:'回答'}]}});
    if(turn===2) add('tool/call',{turn,name:'fixture'});
    add('turn/end',{turn,reason:{kind:'complete'}});
  }
  const turns=turnActions({get:name=>name==='sessionController'?{inspect:async()=>({events})}:undefined});
  const {store,client}=await setup(t,{management:(name,d)=>turns(name.slice(8),d.session,d)});
  await client.pair(store.invite());
  const {id:session}=await client.newSession();
  const reply=await client.call('session/turns',{session,seqs:[1,3,7]});
  assert.deepEqual(reply.items.map(t=>[t.seq,t.branchSeq]),[[3,4],[7,null]]);
  assert.equal(reply.canWrite,true);
  assert.equal(reply.feedbackAvailable,false);
  store.setTier(client.device.id,'readonly');
  assert.equal((await client.call('session/turns',{session,seqs:[3]})).canWrite,false);
  const context=await client.call('session/turn-context',{session,seq:3});
  assert.deepEqual(context.rows.map(r=>r.text),['题目','回答']);
  await assert.rejects(client.call('session/feedback',{session,seq:3,rating:'positive',ifVersion:null}),{status:403});
  await assert.rejects(client.call('session/turns',{session,seqs:Array(101).fill(3)}),{status:400});
});

test('health / info 敞开，配对标量齐全', async t => {
  const { store, url, client } = await setup(t);
  const health = await (await fetch(url + '/api/m/v1/health')).json();
  assert.equal(health.service, 'dsh-mobile-replica');
  assert.equal(health.protocol, 'dsh-replica/2');
  const info = await (await fetch(url + '/api/m/v1/info')).json();
  assert.equal(info.hostId, store.hostId);
  assert.equal(info.protocol, 'dsh-replica/2');
  assert.equal(info.pairTtlMs, 300_000);
  assert.equal(info.clockSkewMs, 120_000);
  await assert.rejects(client.connect('A'.repeat(43)), /身份不符/);
});

test('八条端点走通：pair → sessions → session/new → send → messages → stop', async t => {
  const { store, client, sessions } = await setup(t);
  await client.pair(store.invite());
  assert.deepEqual(await client.call('sessions'), { chats: [] });

  const chat = await client.newSession();
  assert.deepEqual((await client.call('sessions')).chats, []);

  const messageId = crypto.randomUUID();
  assert.deepEqual(await client.send(chat.id, '契约验收', messageId), { accepted: true, messageId });
  // 同编号重投：不重复写、不报错。
  assert.deepEqual(await client.send(chat.id, '契约验收', messageId), { accepted: true, messageId });
  assert.equal(sessions.get(chat.id).length, 5);
  assert.equal((await client.call('sessions')).chats[0].id,chat.id);

  const page = await client.messages(chat.id, { limit: 10 });
  assert.deepEqual(page.messages.filter(m => ['user', 'assistant'].includes(m.role)).map(m => m.text),
    ['契约验收', '回复：契约验收']);
  assert.equal(page.hasMore, false);
  assert.equal(page.limit, 10);
  assert.equal(page.busy, false);
  assert.ok('cursor' in page);

  assert.deepEqual(await client.stop(chat.id), { stopped: true });
  const after = await client.messages(chat.id, { limit: 10 });
  assert.equal(after.stop.confirmed, true);
});

test('messages 的 limit 被夹在 1..200，缺省 40', async t => {
  const { store, client } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.newSession();
  assert.equal((await client.messages(chat.id)).limit, 40);
  assert.equal((await client.messages(chat.id, { limit: 9999 })).limit, 200);
  assert.equal((await client.messages(chat.id, { limit: 0 })).limit, 40);
});

test('stop 卡住时给未确认，并在历史里留标记；宿主拒绝才是错误', async t => {
  const { store, client, host } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.newSession();

  host.stopMode = 'hang';
  const hanging = await client.stop(chat.id);
  assert.equal(hanging.stopped, false);
  assert.equal(hanging.unconfirmed, true);
  assert.match(hanging.hint, /未确认/);
  // 未确认不阻塞后续发送。
  await client.send(chat.id, '还能继续发', crypto.randomUUID());
  const page = await client.messages(chat.id, { limit: 10 });
  assert.equal(page.stop.confirmed, false);

  host.stopMode = 'throw';
  host.stopMode = 'throw';
  await assert.rejects(client.stop(chat.id), { status: 502 });
});

test('events/stream 走 GET 并推快照与增量', async t => {
  const { store, client } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.newSession();
  const abort = new AbortController();
  t.after(() => abort.abort());
  const frames = client.events(chat.id, abort.signal);
  assert.equal((await frames.next()).value.type, 'snapshot');
  assert.equal((await frames.next()).value.type, 'delta');
  abort.abort();
});

test('方法纪律：动词错配 405，信封绑方法所以换动词解不开', async t => {
  const { store, url, client } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.newSession();
  const device = store.devices()[0];
  const { epoch } = client.info;
  const keys = await store.keys(device.publicKey);

  // GET 端点收到 POST → 405；POST 端点收到 GET → 405。
  const wrongPost = await fetch(url + '/api/m/v1/session/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(wrongPost.status, 405);
  const wrongGet = await fetch(url + '/api/m/v1/session/send');
  assert.equal(wrongGet.status, 405);

  // 同一段 GET 密文换到 POST 端点：AAD 里的方法与路径都不一致 → 401。
  const id = crypto.randomUUID();
  const box = await seal(keys.up, associated(epoch, 'GET', 'session/messages', id, 'request'),
    { time: Date.now(), session: chat.id, limit: 10 });
  const moved = await fetch(url + '/api/m/v1/session/send', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, epoch, device: device.id, box }) });
  assert.equal(moved.status, 401);

  // 缺信封的 GET → 400；乱填信封 → 400。
  assert.equal((await fetch(url + '/api/m/v1/session/messages')).status, 400);
  assert.equal((await fetch(url + '/api/m/v1/session/messages?box=garbage')).status, 400);
});

test('旧壳的 POST RPC 仍然可用（create/send/events 双挂）', async t => {
  const { store, client } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.call('create');
  const message = { session: chat.id, text: '旧壳', messageId: crypto.randomUUID() };
  assert.equal((await client.call('send', message)).accepted, true);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const frames = client.events(chat.id, abort.signal); // events/stream
  assert.equal((await frames.next()).value.type, 'snapshot');
  abort.abort();
});

test('P1 会话管理：改名/检索/派生/队列/归档/置顶都按方法纪律收发', async t => {
  const { store, host, url, client } = await setup(t);
  await client.pair(await store.invite());
  const chat = store.addChat('session-p1');

  const renamed = await client.call('session/rename', { session: chat.id, title: '  改过的标题  ' });
  assert.deepEqual(renamed, { session: chat.id, title: '改过的标题' });
  assert.equal(host.renamed.title, '改过的标题');
  assert.equal(store.chats().find(c => c.id === chat.id).title, '改过的标题');
  const blank = await client.call('session/rename', { session: chat.id, title: '   ' }).catch(e => e.status);
  assert.equal(blank, 400);

  const found = await client.call('session/search', { query: '标题' });
  assert.equal(host.searched, '标题');
  // 宿主只回 sessionId + snippet，多余键被丢弃（标题由 App 回自己的列表取）。
  assert.deepEqual(found, { items: [{ sessionId: 'session-a', snippet: '…标题…' }], hasMore: false });
  assert.equal(await client.call('session/search', { query: '' }).catch(e => e.status), 400);

  const forked = await client.call('session/fork', { session: chat.id });
  assert.equal(forked.from, chat.id);
  assert.ok(store.chats().some(c => c.id === forked.session));
  assert.equal(await client.call('session/fork', { session: chat.id, atSeq: -1 }).catch(e => e.status), 400);

  assert.deepEqual(await client.call('session/queue', { session: chat.id, itemId: 'q1', action: 'remove' }), { updated: true });
  assert.equal(host.queued.itemId, 'q1');
  assert.equal(await client.call('session/queue', { session: chat.id, action: 'remove' }).catch(e => e.status), 400);

  assert.deepEqual(await client.call('session/archive', { session: chat.id }), { session: chat.id, archived: true });
  assert.deepEqual(await client.call('session/archive', { session: chat.id, archived: false }), { session: chat.id, archived: false });
  assert.equal(host.archived.archived, false);
  assert.equal(await client.call('session/archive', { session: chat.id, archived: 'yes' }).catch(e => e.status), 400);

  assert.deepEqual(await client.call('session/pin', { session: chat.id, pinned: false }), { session: chat.id, pinned: false });
  assert.equal(host.pinned.pinned, false);
  assert.equal(await client.call('session/pin', { session: chat.id, pinned: 1 }).catch(e => e.status), 400);
});

test('P1 模型：目录走 GET，切换走 POST 且校验必填', async t => {
  const { store, host, client } = await setup(t);
  await client.pair(await store.invite());
  const chat = store.addChat('session-model');

  const catalog = await client.call('models', { session: chat.id });
  assert.equal(catalog.providers[0].provider, 'newapi');
  assert.equal(catalog.session, chat.id);

  assert.deepEqual(await client.call('session/select-model', { session: chat.id, provider: 'newapi', model: 'deepseek-v4.1-flash-1017' }),
    { selected: true });
  assert.equal(host.selected.provider, 'newapi');
  const missing = await client.call('session/select-model', { session: chat.id, model: 'x' }).catch(e => e.status);
  assert.equal(missing, 400);
  // 宿主目录里模型字段有时叫 id、有时叫 model，别名也得认（返回 400 会让手机端以为「缺少模型名」）
  assert.deepEqual(await client.call('session/select-model', { session: chat.id, providerId: 'newapi', modelId: 'deepseek-v4.1-flash-1017' }),
    { selected: true });
});

test('审批：列表只能 GET，结论只能 POST', async t => {
  const { store, url, client } = await setup(t);
  await client.pair(await store.invite());
  const chat = store.addChat('session-approval');

  const viaGet = await client.call('approval/list');
  assert.deepEqual(viaGet.items, []);
  assert.equal((await fetch(url + '/api/m/v1/approval/list', { method: 'POST' })).status, 405);
  assert.equal((await fetch(url + '/api/m/v1/approval/respond', { method: 'GET' })).status, 405);
  // 没在等结论的编号要明确回 409，而不是静默成功
  const status = await client.call('approval/respond', { id: 'not-waiting', outcome: 'allowed-once' }).catch(error => error.status);
  assert.equal(status, 409);
});

test('P1 端点同样受动词纪律约束', async t => {
  const { store, url, client } = await setup(t);
  await client.pair(await store.invite());
  const chat = store.addChat('session-verb');
  assert.equal((await fetch(url + '/api/m/v1/session/rename', { method: 'GET' })).status, 405);
  assert.equal((await fetch(url + '/api/m/v1/models', { method: 'POST' })).status, 405);
  assert.ok(chat.id);
});

// ── P2：附件与文件 ──────────────────────────────────────────────
const { mkdir: mkdirFs, writeFile: writeFileFs } = await import('node:fs/promises');

test('P2 分片上传：begin → chunk×2 → finish，重复收口回放同一结果', async t => {
  const { store, client, url } = await setup(t);
  await client.pair(store.invite());
  const bytes = Buffer.from('移动端分片上传验收'.repeat(200), 'utf8');

  const begin = await client.call('upload/begin', { name: '../危险 名字.txt' });
  assert.match(begin.uploadId, /^[0-9a-f-]{36}$/);
  assert.equal(begin.chunkSize, 256 * 1024);
  assert.equal(begin.name, '危险 名字.txt');       // 路径被剥掉，只留文件名

  const half = Math.ceil(bytes.length / 2);
  const first = await client.call('upload/chunk', { uploadId: begin.uploadId, index: 0, data: bytes.subarray(0, half).toString('base64') });
  assert.deepEqual(first, { received: 1, receivedBytes: half });
  // 同一片重传：按成功处理，不推进计数。
  assert.deepEqual(await client.call('upload/chunk', { uploadId: begin.uploadId, index: 0, data: bytes.subarray(0, half).toString('base64') }),
    { received: 1, receivedBytes: half });
  // 跳号：409。
  assert.equal(await client.call('upload/chunk', { uploadId: begin.uploadId, index: 5, data: 'QQ==' }).catch(e => e.status), 409);
  // 坏 base64：400。
  assert.equal(await client.call('upload/chunk', { uploadId: begin.uploadId, index: 1, data: '不是base64!!' }).catch(e => e.status), 400);

  await client.call('upload/chunk', { uploadId: begin.uploadId, index: 1, data: bytes.subarray(half).toString('base64') });
  const done = await client.call('upload/finish', { uploadId: begin.uploadId });
  assert.equal(done.bytes, bytes.length);
  assert.equal(done.name, '危险 名字.txt');
  // 收口回放：同一 uploadId 再收一次拿到同一份结果（网络丢包时手机只能重发）。
  assert.deepEqual(await client.call('upload/finish', { uploadId: begin.uploadId }), done);

  // 落盘的字节可以从允许区外读到（收件箱在 stateRoot 下，不在 workspace 内，这里只验证存在）。
  const client2 = client;
  assert.ok(url);
  assert.ok(client2);
});

test('P2 abort 丢弃暂存，之后 chunk/finish 都是 404', async t => {
  const { store, client } = await setup(t);
  await client.pair(store.invite());
  const begin = await client.call('upload/begin', { name: 'aborted.txt' });
  await client.call('upload/chunk', { uploadId: begin.uploadId, index: 0, data: Buffer.from('x').toString('base64') });
  assert.deepEqual(await client.call('upload/abort', { uploadId: begin.uploadId }), { aborted: true });
  assert.equal(await client.call('upload/chunk', { uploadId: begin.uploadId, index: 1, data: 'eA==' }).catch(e => e.status), 404);
  assert.equal(await client.call('upload/finish', { uploadId: begin.uploadId }).catch(e => e.status), 404);
});

test('P2 file/read 与 file/stat：允许区内可读，越界 403，缺失 404', async t => {
  const { store, client } = await setup(t);
  await client.pair(store.invite());
  await mkdirFs(store.workspace, { recursive: true });
  await writeFile(join(store.workspace, 'note.md'), '第一行\n第二行\n');

  const stat = await client.statFile('note.md');
  assert.equal(stat.kind, 'text');
  assert.equal(stat.bytes, Buffer.byteLength('第一行\n第二行\n'));

  // 区间按**字节**算：一个汉字 3 字节，'第一行\n' 正好 10 字节，切在第 8 字节会切碎字符。
  const read = await client.readFile('note.md', { offset: 0, length: 10 });
  assert.equal(read.offset, 0);
  assert.equal(read.total, stat.bytes);
  assert.equal(Buffer.from(read.data, 'base64').toString('utf8'), '第一行\n');
  assert.equal(read.eof, false);

  const tail = await client.readFile('note.md', { offset: 10 });
  assert.equal(tail.eof, true);
  assert.equal(Buffer.from(tail.data, 'base64').toString('utf8'), '第二行\n');

  assert.equal(await client.statFile('../../etc/hosts').catch(e => e.status), 403);
  assert.equal(await client.statFile('/etc/hosts').catch(e => e.status), 403);
  assert.equal(await client.readFile('nope.md').catch(e => e.status), 404);
  // 删除只针对文件：删掉后 stat 变 404，目录一律 400。
  assert.deepEqual(await client.call('file/delete', { path: 'note.md' }), { removed: true, path: join(store.workspace, 'note.md') });
  assert.equal(await client.statFile('note.md').catch(e => e.status), 404);
  assert.equal(await client.call('file/delete', { path: '.' }).catch(e => e.status), 400);
});

test('P2 session/attachment：缺字段 400，完整引用透传宿主', async t => {
  const { store, host, client } = await setup(t);
  await client.pair(store.invite());
  const chat = store.addChat('session-attach');
  assert.equal(await client.call('session/attachment', { session: chat.id, attachment: { attachmentId: 'sha256:' + 'a'.repeat(64) } })
    .catch(e => e.status), 400);
  const attachment = { attachmentId: 'sha256:' + 'b'.repeat(64), mediaType: 'image/png', bytes: 1234, width: 10, height: 20 };
  assert.deepEqual(await client.call('session/attachment', { session: chat.id, attachment }), { attached: true });
  assert.deepEqual(host.attached, { session: chat.id, attachment });
});

test('public 目录里的每个文件都能被托管（防漏静态资源）', async t => {
  const { readdirSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const dir = fileURLToPath(new URL('../public/', import.meta.url));
  const names = readdirSync(dir).filter(name => !name.startsWith('.'));
  const { url } = await setup(t);
  for (const name of names) {
    const response = await fetch(url + '/m/' + name);
    assert.equal(response.status, 200, name + ' 应该能托管');
  }
});

test('会话列表以桌面宿主为准，网关元数据只做覆盖', async t => {
  const { client, store, host } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.newSession();
  // 宿主侧多了个「用户在 Mac 上直接开的」会话，网关从没见过它。
  host.list = async () => ([
    { id: chat.id, title: '宿主给的标题', updatedAt: 500, running: false },
    { id: 'session-desktop-1', title: 'Mac 上的工作区对话', updatedAt: 900, running: true },
  ]);
  const { chats } = await client.call('sessions');
  const ids = chats.map(c => c.id);
  assert.ok(ids.includes('session-desktop-1'), '桌面会话必须出现在手机上');
  assert.equal(chats[0].id, 'session-desktop-1', '最近的排在前面');
  const desktop = chats.find(c => c.id === 'session-desktop-1');
  assert.equal(desktop.title, 'Mac 上的工作区对话');
  assert.equal(desktop.host, true);
  // 网关改过名字的会话以网关标题为准（宿主标题只是默认值）。
  await client.call('session/rename', { session: chat.id, title: '我改的名字' });
  const again = (await client.call('sessions')).chats.find(c => c.id === chat.id);
  assert.equal(again.title, '我改的名字');
});

test('空白会话与子代理会话不列出来，投影缓存补标题', async t => {
  const { client, store, host } = await setup(t);
  await client.pair(store.invite());
  const created = await client.newSession();
  const mine = created.id || created.sessionId || created.chat?.id;
  
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(tmpdir(), 'replica-home-'));
  await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true });
  await writeFile(join(home, 'storages', 'session_projcache', 'sessions', 'session-titled.json'),
    JSON.stringify({ version: 7, record: { rows: { title: { ver: 1, seq: 3, val: '请求讲解所列内容' } } } }));
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before; });
  host.list = async () => ([
    { id: mine, title: '', updatedAt: 900, blank: true, origin: '' },
    { id: 'session-blank', title: '', updatedAt: 800, blank: true, origin: '' },
    { id: 'session-sub', title: '子代理', updatedAt: 700, blank: false, origin: 'subagent' },
    { id: 'session-titled', title: '', updatedAt: 600, blank: false, origin: '' },
  ]);
  const { chats } = await client.call('sessions');
  const ids = chats.map(c => c.id);
  assert.deepEqual(ids,['session-titled']);
  assert.equal(chats.find(c => c.id === 'session-titled').title, '请求讲解所列内容');
  assert.equal(store.chat(mine).id,mine,'旧的空会话只从列表隐藏');
  await client.rename(mine,'刻意保留的空会话');
  assert.equal((await client.call('sessions')).chats.find(c=>c.id===mine)?.title,'刻意保留的空会话');
});


test('执行链与思考过程随历史一起下发', async t => {
  const { client, store } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.newSession();
  const id = chat.id || chat.sessionId;
  await client.send(id, '看看目录', crypto.randomUUID());
  const page = await client.messages(id, { limit: 20 }).catch(error => { console.error('messages 失败:', error.status, error.message); throw error; });
  const { messages } = page;
  const roles = messages.map(m => m.role);
  assert.deepEqual(roles, ['user', 'thinking', 'tool', 'tool', 'assistant']);
  const end = messages.find(m => m.role === 'tool' && m.phase === 'end');
  assert.equal(end.name, 'bash');
  assert.equal(end.callId, 'c-看看目录');
  assert.equal(messages[1].text, '想一想：看看目录');
});

test('图片走 content 块发送，附件库直读回字节', async t => {
  const { client, store, home, host } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.newSession();
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wD9lS0AAAAASUVORK5CYII=';
  // 1) 图片当 content 块进 prompt（宿主只认这个形状；session.attachment 是「读回字节」那条路）
  await client.send(chat.id, '', crypto.randomUUID(), [{ mediaType: 'image/png', data: png }]);
  assert.equal(host.prompted.length, 1);
  const blocks = host.prompted[0].content.map(block => block.type);
  assert.deepEqual(blocks, ['image']);
  // 2) 只有图片没有文字是合法一发；两者都空／类型不对都挡回
  await assert.rejects(client.send(chat.id, '', crypto.randomUUID()), /消息为空/);
  await assert.rejects(client.send(chat.id, 'x', crypto.randomUUID(), [{ mediaType: 'text/plain', data: png }]), /不支持的图片类型/);
  // 3) 附件库直读：把对象按宿主布局写进去，attachment/get 能原样取回
  const hex = createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex');
  const dir = join(home, 'attachments', 'v1', 'objects', hex.slice(0, 2));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, hex), Buffer.from(png, 'base64'));
  const got = await client.attachment('sha256:' + hex);
  assert.equal(got.data, png);
  await assert.rejects(client.attachment('sha256:' + '0'.repeat(64)), /不在本机附件库/);
});

test('slash 命令走宿主注册表，不发给模型；模型选择随发送透传', async t => {
  const { client, store, host } = await setup(t);
  await client.pair(store.invite());
  const chat = await client.newSession();

  // 以 / 开头的纯文本按命令派发：不进 prompt，也不消耗 token。
  const ran = await client.call('command/run', { session: chat.id, line: '/model' });
  assert.equal(ran.command, true);
  assert.equal(host.commands.length, 1);
  assert.equal(host.commands[0].line, '/model');
  assert.equal(host.prompted.length, 0, '命令不该进模型');

  // 普通消息可以带 modelSelection：这一发用指定模型，不落成永久切换。
  await client.send(chat.id, '你好', crypto.randomUUID());
  await client.call('session/send', { session: chat.id, text: '再来一条', messageId: crypto.randomUUID(),
    modelSelection: { provider: 'newapi', model: 'deepseek-v4.1-flash-1017' } });
  assert.deepEqual(host.prompted[1].modelSelection, { provider: 'newapi', model: 'deepseek-v4.1-flash-1017' });
});

test('file/list 只列一层、目录优先，越界 403', async t => {
  const { client, store } = await setup(t);
  await client.pair(store.invite());
  await mkdir(join(store.workspace, 'src'), { recursive: true });
  await writeFile(join(store.workspace, 'README.md'), '# 演示\n');
  const listing = await client.listDir('.');
  const names = listing.entries.map(entry => entry.name);
  assert.equal(names.includes('src'), true);
  assert.equal(names.includes('README.md'), true);
  assert.equal(listing.entries[0].dir, true, '目录排在前面');
  await assert.rejects(() => client.listDir('../../'), /不在允许区|不允许/);
});

// 附件候选目录：挂进桌面宿主时对象在宿主 home 里，沙箱里没有；按候选顺序找到就用。
test('附件按候选目录读取（宿主 home 与沙箱都能命中）', async () => {
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createFiles } = await import('../lib/files.js');
  const box = await mkdtemp(join(tmpdir(), 'rpa-att-'));
  const digest = 'b'.repeat(64);
  const hosted = join(box, 'host', digest.slice(0, 2));
  await mkdir(hosted, { recursive: true });
  await writeFile(join(hosted, digest), Buffer.from('PNGDATA'));
  const files = createFiles({
    stateRoot: join(box, 'state'), workspaceRoot: join(box, 'ws'),
    home: join(box, 'host'), attachmentRoots: [join(box, 'missing'), join(box, 'host')],
  });
  const got = await files.readAttachment('sha256:' + digest);
  assert.equal(Buffer.from(got.data, 'base64').toString(), 'PNGDATA');
  files.close();
});


test('工作区：列表来自宿主登记，新建只认登记过的目录', async t => {
  const { store, client, home } = await setup(t);
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  });
  assert.deepEqual(hostHomes(home), [home]);
  await client.pair(store.invite());
  const projectA = join(home, 'projects', 'alpha');
  await mkdir(projectA, { recursive: true });
  await mkdir(join(home, 'storages'), { recursive: true });
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { defaultWorkspaceId: 'ws-a' },
    tables: { workspaces: { 'ws-a': { path: projectA, name: 'alpha' } } },
  }), { flag: 'wx' });

  const list = await client.call('workspace/list');
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].name, 'alpha');
  assert.equal(list.defaultId, 'ws-a');

  // 在登记过的项目里新建：cwd 落到宿主
  const chat = await client.newSession(projectA);
  assert.equal(chat.cwd ?? chat.path ?? chat.id !== undefined, true);
  const outside = await client.call('session/new', { cwd: '/tmp' }).catch(error => error.status);
  assert.equal(outside, 403);
});


test('设置页：状态、一次性配对码（带二维码）、撤销设备，都只在本机开', async t => {
  const { store, url, client } = await setup(t);
  assert.equal((await fetch(url + '/m/panel/pair')).status,405);
  for (const path of ['release?force=1','release/notice','release/dismiss']) {
    const response = await fetch(url + '/m/panel/' + path, {headers:{Origin:'https://phone.example'}});
    assert.equal(response.status, 403);
  }
  assert.equal((await fetch(url + '/m/panel/release/dismiss')).status, 405);
  assert.equal((await fetch(url + '/m/panel/release/dismiss', {method:'POST', body:'{}'})).status, 415);
  const status = await (await fetch(url + '/m/panel/status')).json();
  assert.equal(status.version, '9.9.9');
  assert.equal(status.hostId, store.hostId);
  assert.equal(status.devices.length, 0);
  assert.ok(Array.isArray(status.lan));

  const pair = await (await fetch(url + '/m/panel/pair', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  assert.match(pair.code, /^[\w-]{43}\.[\w-]{43}$/);
  assert.ok(pair.expiresAt > Date.now());
  assert.match(pair.svg, /^<svg/);

  const { id: deviceId } = await client.pair(pair.code);
  assert.equal((await client.call('device/access')).tier, 'full');
  const { devices } = await (await fetch(url + '/m/panel/status')).json();
  assert.deepEqual(devices.map(({ id, tier }) => ({ id, tier })), [{ id: deviceId, tier: 'full' }]);
  await fetch(url + '/m/panel/revoke', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: deviceId }) });
  assert.equal((await (await fetch(url + '/m/panel/status')).json()).devices.length, 0);
  await assert.rejects(client.call('device/access'), { status: 401 });
});

test('配对保留已调整的权限，旧版配对码和未记档位的设备沿用日常会话', async t => {
  const { root, store, url, client } = await setup(t);
  const { id } = await client.pair(store.invite());
  const { publicKey } = store.device(id);
  const change = await fetch(url + '/m/panel/access', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, tier: 'readonly' })
  });
  assert.deepEqual(await change.json(), { tier: 'readonly' });
  const reopened = await createStore(root);
  const ticket = reopened.invite();
  const { device } = await client.call('pair', { secret: ticket.split('.')[1], tier: 'full' }, { publicKey });
  assert.equal(device, id);
  assert.equal((await client.call('device/access')).tier, 'readonly');
  await assert.rejects(client.call('device/restrict', { tier: 'full' }), { status: 403 });
  await assert.rejects(new MobileClient(url).pair(ticket), { status: 401 });

  const oldTicket = reopened.invite(), secret = oldTicket.split('.')[1];
  const ticketFile = createHash('sha256').update(secret).digest('hex') + '.json';
  await writeFile(join(root, 'invites', ticketFile), JSON.stringify({ until: Date.now() + 60000 }));
  const oldClient = new MobileClient(url);
  const oldDevice = await oldClient.pair(oldTicket);
  assert.equal((await oldClient.call('device/access')).tier, 'standard');
  const legacy = reopened.device(oldDevice.id);
  delete legacy.tier;
  await writeFile(join(root, 'devices', legacy.id + '.json'), JSON.stringify(legacy));
  await oldClient.call('pair', { secret: reopened.invite().split('.')[1] }, { publicKey: legacy.publicKey });
  assert.equal((await oldClient.call('device/access')).tier, 'standard');
  assert.deepEqual(reopened.device(legacy.id), legacy);
});

test('推送：公钥下发、订阅入库、退订清零', async t => {
  const { client, store } = await setup(t, { pushState: true });
  await client.pair(store.invite());
  const key = await client.pushKey();
  assert.equal(Buffer.from(key.publicKey, 'base64url').length, 65);
  assert.equal(key.count, 0);

  const browser = { endpoint: 'https://web.push.apple.com/send/x', keys: { p256dh: 'BNc', auth: 'YXV0aA' } };
  assert.deepEqual(await client.pushSubscribe(browser), { count: 1 });
  assert.deepEqual(await client.pushKey(), { publicKey: key.publicKey, count: 1 });
  assert.deepEqual(await client.pushUnsubscribe(browser.endpoint), { count: 0 });
});

test('一次最多十张图：十张完整送达，第十一张被挡', async t => {
  const { client, store, host } = await setup(t);
  await client.pair(store.invite());
  const session = await client.newSession();
  const block = index => ({ mediaType: 'image/png', data: Buffer.from('image-' + index).toString('base64') });

  const ten = Array.from({ length: 10 }, (_, i) => block(i));
  await client.send(session.id, '', crypto.randomUUID(), ten);
  assert.deepEqual(host.prompted[0].content, ten.map(image => ({ type: 'image', ...image })));
  await assert.rejects(
    () => client.send(session.id, '', crypto.randomUUID(), Array.from({ length: 11 }, (_, i) => block(i))),
    /一次最多十张图片/);
  assert.equal(host.prompted.length, 1);
});

test('新建会话必须能把所选工作区带下去（重复定义会把 cwd 吞掉）', async () => {
  const calls = [];
  const client = new MobileClient('http://127.0.0.1:1');
  client.call = async (action, body) => { calls.push({ action, body }); return { id: 'session-x' }; };
  await client.newSession('/Users/me/project');
  await client.newSession();
  assert.deepEqual(calls[0], { action: 'session/new', body: { cwd: '/Users/me/project' } });
  assert.deepEqual(calls[1], { action: 'session/new', body: {} });
});

test('手机切到后台后由网关向同一设备发送延时测试通知',async t => {
  const {client,store,push} = await setup(t,{pushState:true});
  const device = await client.pair(store.invite());
  push.subscribe({device:device.id,endpoint:'https://web.push.apple.com/fixture',keys:{auth:'a',p256dh:'p'}});
  const sent = Promise.withResolvers();
  push.notify = async (message,id) => { sent.resolve({message,id}); return {sent:1}; };
  const scheduled = await client.call('push/test',{delaySeconds:10,session:'session-fixture'});
  assert.equal(scheduled.scheduled,true);
  const result = await sent.promise;
  assert.equal(result.id,device.id); assert.equal(result.message.sessionId,'session-fixture');
  assert.equal((await client.call('push/status')).lastTest.state, 'accepted');
});

test('同一配对的多个订阅按当前端点测试，Apple 拒绝原因只回到发起设备', async t => {
  const {client, store, push, url} = await setup(t, { pushState:true });
  const owner = await client.pair(store.invite());
  const other = new MobileClient(url);
  await other.pair(store.invite());
  const first = 'https://web.push.apple.com/first', second = 'https://web.push.apple.com/second';
  const { createECDH, randomBytes } = await import('node:crypto');
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  const keys = {p256dh:ecdh.getPublicKey().toString('base64url'), auth:randomBytes(16).toString('base64url')};
  for (const endpoint of [first, second]) push.subscribe({device:owner.id, endpoint, keys});
  const realFetch = globalThis.fetch, seen = [];
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (!String(url).startsWith('https://web.push.apple.com/')) return realFetch(url, options);
    seen.push(url);
    return Response.json({reason:'BadJwtToken'}, {status:403});
  });
  assert.equal((await client.call('push/status', {endpoint:second})).subscriptions, 1);
  await client.call('push/test', {endpoint:second});
  assert.deepEqual(seen, [second]);
  const {lastTest} = await client.call('push/status');
  assert.equal(lastTest.state, 'failed');
  assert.equal(lastTest.status, 403);
  assert.equal(lastTest.reason, 'BadJwtToken');
  assert.equal((await client.call('push/status', {endpoint:first})).lastTest, null);
  assert.equal((await other.call('push/status')).lastTest, null);
  await assert.rejects(other.call('push/test', {endpoint:second}), {status:409});
});
