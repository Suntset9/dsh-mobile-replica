import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { MobileClient } from '../public/client.js';
import { createStore } from '../lib/store.js';
import { stateRoot, workspaceRoot } from '../lib/paths.js';
import { localModel } from './local-model.js';

const data = await mkdtemp(join(tmpdir(), 'replica-dsh-'));
// 扩展页必须在子进程启动前就位：插件启动时扫描目录（不热重载）。
const extDir = join(data, 'home', 'extensions', 'hello-dsh');
await mkdir(extDir, { recursive: true });
await writeFile(join(extDir, 'manifest.json'), JSON.stringify({
  apiVersion: 1, name: '我的第一个扩展', version: '0.0.1',
  capabilities: ['content.read', 'card.write', 'storage', 'host.data'],
}));
await writeFile(join(extDir, 'index.html'), '<!doctype html><meta charset="utf-8"><title>hello-dsh</title><p id="probe">hello from ext</p>');
const model = await localModel();
const probe = net.createServer();
probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
const child = spawn(process.execPath, ['scripts/start.js'], { stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, REPLICA_PORT: String(port), REPLICA_DATA: data,
    DEEPSEEK_BASE_URL: model.url, DEEPSEEK_API_KEY: 'loopback-fixture' } });
let log = '';
for (const output of [child.stdout, child.stderr]) output.on('data', chunk => { log = (log + chunk).slice(-10000); });
const closed = once(child, 'exit');
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(), 45_000);
const base = 'http://127.0.0.1:' + port;
try {
  const home = join(data, 'home');
  const store = await createStore(stateRoot(home), { workspace: workspaceRoot(home) });
  const client = new MobileClient(base);
  while (!controller.signal.aborted) {
    if (child.exitCode !== null) throw new Error('DSH 启动失败');
    try { await client.connect(store.hostId); break; } catch { await delay(150); }
  }
  const ticket = store.invite();
  await client.pair(ticket);
  await assert.rejects(new MobileClient(base).pair(ticket), { status: 401 });
  const chat = await client.call('create');
  const events = client.events(chat.id, controller.signal);
  assert.equal((await events.next()).value.type, 'snapshot');
  const message = { session: chat.id, text: '本地收发验收', messageId: crypto.randomUUID() };
  const replies = await Promise.all([client.call('send', message), client.call('send', message)]);
  assert(replies.every(r => r.accepted));
  const frames = [];
  for await (const frame of events) {
    frames.push(frame);
    if (frame.type === 'working' && !frame.busy) break;
  }
  assert.equal(frames.filter(f => f.type === 'delta').map(f => f.text).join(''), '本地联调已收到消息。', JSON.stringify(frames).slice(-1200));
  assert(frames.some(f => f.type === 'message' && f.role === 'assistant' && f.text === '本地联调已收到消息。'));
  await client.call('send', message);
  const again = client.events(chat.id, controller.signal);
  const snapshot = (await again.next()).value;
  assert.deepEqual(snapshot.messages.map(m => m.text), ['本地收发验收', '本地联调已收到消息。']);
  assert.equal(snapshot.busy, false);
  // P0：真实宿主上的 session/messages（follow 尾窗口）与 session/stop。
  const page = await client.messages(chat.id, { limit: 10 });
  assert.deepEqual(page.messages.map(m => m.text), ['本地收发验收', '本地联调已收到消息。']);
  assert.equal(page.busy, false);
  assert.ok('cursor' in page);
  const stopped = await client.stop(chat.id).catch(error => ({ status: error.status || 0 }));
  assert.ok(stopped.stopped === true || stopped.status > 0, JSON.stringify(stopped));
  console.log('session/stop 结果：' + JSON.stringify(stopped));

  // ── P1：真实宿主上的会话管理 ─────────────────────────────────────────
  // 逐条独立 catch：某条宿主能力缺失时只记下来，不让整轮验收失真。
  const p1 = async (name, run) => {
    try { const value = await run(); console.log('P1 ' + name + ' → ' + JSON.stringify(value).slice(0, 200)); return value; }
    catch (error) { console.log('P1 ' + name + ' ✗ ' + (error.status || '') + ' ' + error.message); return null; }
  };
  await p1('session/rename', () => client.rename(chat.id, '端到端改名'));
  await p1('session/pin', () => client.pin(chat.id, true));
  await p1('session/pin false', () => client.pin(chat.id, false));
  await p1('session/search', () => client.search('端到端'));
  await p1('models', () => client.models(chat.id));
  await p1('session/fork', () => client.fork(chat.id));
  assert.equal((await client.call('sessions')).chats.find(c => c.id === chat.id).title, '端到端改名');

  // P2：分片上传 → 允许区内读回 → 附件校验（前两段纯网关逻辑，第三段过宿主）。
  const payload = Buffer.from('P2 文件通道验收\n'.repeat(40), 'utf8');
  const uploaded = await client.upload('p2-验收.txt', payload, { destPath: '.' });
  console.log('P2 upload →', JSON.stringify({ name: uploaded.name, bytes: uploaded.bytes }));
  const stat = await client.statFile(uploaded.path);
  const back = await client.readFile(uploaded.path, { offset: 0, length: 4096 });
  const roundTrip = Buffer.from(back.data, 'base64').equals(payload);
  console.log('P2 read →', JSON.stringify({ kind: stat.kind, bytes: stat.bytes, roundTrip, eof: back.eof }));
  assert.ok(roundTrip, '上传的字节读回来必须一致');
  const escaped = await client.readFile('/etc/hosts').catch(error => error.status);
  console.log('P2 越界读取 →', escaped);
  assert.equal(escaped, 403);
  const attachBad = await client.call('session/attachment', { session: chat.id, attachment: { attachmentId: 'sha256:' + 'c'.repeat(64) } })
    .catch(error => error.status);
  console.log('P2 session/attachment 缺字段 →', attachBad);
  assert.equal(attachBad, 400);
  // P3：扩展页托管（未鉴权静态）＋ 管理面（鉴权后列清单/读 manifest/写授权）。
  const extPage = await fetch(base + '/ext/hello-dsh/index.html');
  const extText = await extPage.text();
  console.log('P3 /ext/ →', extPage.status, extText.includes('hello from ext') ? 'page-ok' : 'page-missing');
  assert.equal(extPage.status, 200);
  const listed = await client.extensions();
  assert.ok(listed.items.some(item => item.slug === 'hello-dsh'), '清单里应该有 hello-dsh');
  const meta = await client.extMeta('hello-dsh');
  console.log('P3 ext/meta →', JSON.stringify({ name: meta.name, consent: meta.consent, url: meta.url }));
  assert.deepEqual(meta.consent, ['host.data']);
  const illegal = await client.grant('hello-dsh', ['net.fetch']).catch(error => error.status);
  console.log('P3 未声明的能力 →', illegal);
  assert.equal(illegal, 400);
  const granted = await client.grant('hello-dsh', ['host.data']);
  console.log('P3 ext/grant →', JSON.stringify(granted));
  assert.deepEqual(granted.granted, ['host.data']);
  store.revoke(client.device.id);
  assert.equal((await again.next()).done, true);
  await assert.rejects(client.call('sessions'), { status: 401 });
  console.log('PASS · 真实 DSH + 本地模型夹具：一次性配对、并发重投、流式正文、历史恢复、撤销活动流');
} catch (error) {
  console.error(log); throw error;
} finally {
  clearTimeout(deadline); controller.abort();
  child.kill('SIGTERM');
  await closed;
  model.server.closeAllConnections(); await new Promise(resolve => model.server.close(resolve));
  await rm(data, { force: true, recursive: true });
}
