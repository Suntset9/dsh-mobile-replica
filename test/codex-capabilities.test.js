import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash, sign } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codexProgress } from '../lib/codex/progress.js';
import { nativeApproval } from '../lib/codex/permissions.js';
import { projectActionsFor } from '../lib/codex/mobile-actions.js';
import { codexUpdater, codexReleaseCheck } from '../lib/codex/update.js';
import { desktopBackground } from '../lib/codex/background.js';
import { desktopLive } from '../lib/codex/desktop-live.js';
import { createApprovals } from '../lib/approvals.js';
import { requireAccess } from '../lib/device-access.js';
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'codex-cap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('native permission scopes are an explicit decision on exactly the displayed grant', async () => {
  const p = {
    reason: '读取资料',
    cwd: '/work',
    permissions: { network: { enabled: true }, fileSystem: { read: ['/work/a'], write: null } },
  };
  const item = nativeApproval('item/permissions/requestApproval', p);
  assert.match(item.reason, /\/work\/a/);
  assert.deepEqual(item.response('allowed-session'), { permissions: p.permissions, scope: 'session' });
  assert.deepEqual(item.response('rejected'), { permissions: {}, scope: 'turn' });
  const cmd = nativeApproval('item/commandExecution/requestApproval', {
    command: 'pwd',
    availableDecisions: ['accept', 'decline'],
  });
  assert.equal(cmd.allowSession, false);
  assert.equal(cmd.response('allowed-once').decision, 'accept');
  const holdings = createApprovals(null, { subscribed: () => true });
  const done = holdings.hold({ sessionId: 's', ...cmd }, () => undefined);
  const [{ id }] = holdings.list('s');
  assert.throws(() => holdings.respond(id, 'allowed-session', 's'), { status: 400 });
  holdings.respond(id, 'allowed-once', 's');
  assert.equal(await done, 'allowed-once');
  holdings.close();
  assert.throws(() => requireAccess('readonly', 'codex/review'), { status: 403 });
  assert.throws(() => requireAccess('standard', 'codex/project-roots'), { status: 403 });
  assert.doesNotThrow(() => requireAccess('readonly', 'codex/progress'));
});

test('project root saves retain the winning edit and accept a retry of an applied selection', async t => {
  const base = await realpath(await temporary(t));
  const [first, second, third] = await Promise.all(['first','second','third'].map(async name => {
    const path = join(base, name); await mkdir(path); return path;
  }));
  let paths = [first], writes = 0;
  const action = projectActionsFor({async call(method, data) {
    assert.equal(method, 'project/update');
    paths = data.roots.map(root => root.path);
    writes++;
  }}, async () => [{id:'project', roots:paths.map(path => ({path}))}]);
  const save = added => action('codex/project-roots', {workspaceId:'project', roots:[first,added], expectedRoots:[first]});
  const [a,b] = await Promise.allSettled([save(second),save(third)]);
  assert.equal(a.status,'fulfilled'); assert.equal(b.reason.status,409);
  await save(second); assert.equal(writes,1); assert.deepEqual(paths,[first,second]);
});

test('progress can be reopened and read by file without including all patch bodies in the overview', async (t) => {
  const root = await temporary(t),
    rpc = { call: async () => ({ data: [] }) };
  let progress = codexProgress(root, rpc);
  const ids = { threadId: 'thread-one', turnId: 'turn-one' };
  progress.observe('turn/plan/updated', { ...ids, plan: [{ step: 'Check', status: 'completed' }] });
  progress.observe('turn/diff/updated', { ...ids, diff: '-one\n+two' });
  progress.observe('item/completed', {
    ...ids,
    item: { type: 'fileChange', changes: [{ path: 'a', kind: { type: 'update' }, diff: '+two' }] },
  });
  progress.observe('thread/tokenUsage/updated', {
    ...ids,
    tokenUsage: {
      last: { totalTokens: 75 },
      modelContextWindow: 100,
      total: { inputTokens: 40, cachedInputTokens: 10, outputTokens: 35 },
    },
  });
  progress.close();
  progress = codexProgress(root, rpc);
  t.after(() => progress.close());
  const all = await progress.read('thread-one', true);
  assert.deepEqual(all.turns[0].files, [{ path: 'a', kind: 'update', added: 1, removed: 0 }]);
  assert.equal(all.turns[0].steps[0].step, 'Check');
  assert.equal(all.contextPressure.pressureTokens, 75);
  assert.equal(all.tokenUsage.uncachedInputTokens, 30);
  assert.equal((await progress.read('thread-one', true, { turnId: 'turn-one', path: 'a' })).diff, '+two');
  assert.equal((await progress.read('thread-one', true, { turnId: 'turn-one' })).diff, '-one\n+two');
  assert.deepEqual((await progress.read('thread-two', true)).turns, []);
});

test('desktop background finds short completed turns when the PWA never opened the conversation', async (t) => {
  let now = 100000,
    subscribed = false,
    reads = 0;
  const events = [],
    thread = { id: 'test', status: { type: 'idle' }, updatedAt: 104 };
  const bg = desktopBackground({
    now: () => now,
    subscribed: () => subscribed,
    notify: (e) => events.push(e),
    desktop: { recent: async () => [thread] },
    rpc: {
      call: async () => {
        reads++;
        return {
          data: [
            { id: 'new', completedAt: 104, status: 'completed' },
            { id: 'old', completedAt: 99, status: 'completed' },
          ],
        };
      },
    },
  });
  t.after(() => bg.close());
  await bg.poll();
  assert.equal(reads, 0);
  subscribed = true;
  now = 105000;
  await bg.poll();
  await bg.poll();
  assert.deepEqual(
    events.map((e) => [e.tag, e.sessionId]),
    [['codex-new', 'session-codex-test']]
  );
  assert.equal(reads, 1);
});

test('background observation leaves idle desktop writers alone and releases a turn that ends while joining', { timeout:5000 }, async t => {
  const server = new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  const live = desktopLive({url:'ws://127.0.0.1:'+server.address().port},{end(){}},{forget(){}},{subscribed:()=>true});
  t.after(async () => { live.close(); await new Promise(resolve => server.close(resolve)); });
  const resumes = [], released = Promise.withResolvers();
  server.on('connection',socket => socket.on('message',data => {
    const {id,method,params} = JSON.parse(data);
    if (id == null) return;
    let result = {};
    if (method==='thread/loaded/list') result = {data:['idle','finishing'],nextCursor:null};
    if (method==='thread/read') result = {thread:{status:{type:params.threadId==='idle' ? 'idle' : 'active'}}};
    if (method==='thread/resume') {
      resumes.push(params.threadId);
      result = {thread:{id:params.threadId,status:{type:'idle'}}};
    }
    if (method==='thread/unsubscribe') released.resolve(params.threadId);
    socket.send(JSON.stringify({id,result}));
  }));
  await live.watchLoaded([{id:'idle'},{id:'finishing'}]);
  assert.deepEqual(resumes,['finishing']);
  assert.equal(await released.promise,'finishing');
});

test('Codex updates follow their own channel and install only a matching signed archive', async (t) => {
  const root = await temporary(t),
    version = '0.2.0',
    target = '0.2.1',
    dest = join(root, 'codex-mobile');
  const checker = codexReleaseCheck(version, async (url) =>
    Response.json(
      url.includes('matching-refs')
        ? [{ ref: 'refs/tags/v9.0.0' }, { ref: 'refs/tags/codex-v0.2.1' }]
        : { tag_name: 'codex-v0.2.1' }
    )
  );
  const [a, b] = await Promise.all([checker(), checker()]);
  assert.equal(a.latest, target);
  assert.deepEqual(a, b);
  await mkdir(join(dest, 'scripts'), { recursive: true });
  await writeFile(join(dest, 'scripts', 'install-codex.js'), '// fixture');
  const zip = join(root, 'fixture.tar');
  execFileSync('tar', ['-cf', zip, '-C', root, 'codex-mobile']);
  const bytes = await readFile(zip);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let owner = 'codex-mobile',
    corrupt = false,
    installs = 0;
  const read = async (url) => {
    if (url.endsWith('.zip')) return corrupt ? Buffer.from('bad') : bytes;
    const manifest = Buffer.from(
      JSON.stringify({
        version: target,
        name: owner,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
      })
    );
    return Buffer.from(
      JSON.stringify({
        manifest: manifest.toString('base64'),
        signature: sign(null, manifest, privateKey).toString('base64'),
      })
    );
  };
  const updater = codexUpdater({
    root,
    version,
    check: checker,
    read,
    key: publicKey,
    install: async (file) => {
      assert.equal(await readFile(file, 'utf8'), '// fixture');
      installs++;
    },
  });
  owner = 'dsh-mobile-replica';
  await updater.start(target);
  await updater.settled();
  assert.equal(updater.status().phase, 'failed');
  owner = 'codex-mobile';
  corrupt = true;
  await updater.start(target);
  await updater.settled();
  assert.equal(installs, 0);
  corrupt = false;
  await Promise.all([updater.start(target), updater.start(target)]);
  await updater.settled();
  assert.equal(updater.status().phase, 'waiting');
  assert.equal(installs, 1);
  const reopened = codexUpdater({ root, version: target, check: checker });
  assert.equal(reopened.status().phase, 'active');
});
