import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { publicRelay } from '../scripts/relay-https.js';
import { projectGit } from '../lib/project-git.js';
import { workflows } from '../lib/conversation-tools.js';
import { preferenceRows } from '../lib/host-preferences.js';
import { ownRelease } from '../lib/mobile-admin.js';
import { prepareArchiveCleanup, sweepArchives } from '../lib/archive-maintenance.js';
import { requireAccess } from '../lib/device-access.js';
const fixture = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'replica-parity-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
test('工作流按阶段和成员折叠，中断和失败保留真实结局', () => {
  const events = [
    ['run-start', { name: '分析' }],
    ['agent-start', { phase: '评审', seq: 1, label: '甲' }],
    ['agent-end', { seq: 1, outcome: 'failed' }],
    ['agent-start', { phase: '实施', seq: 2, label: '乙' }],
  ].map(([t, d]) => ({ type: 'tool-workflow/' + t, data: { runId: 'r', ...d } }));
  assert.deepEqual(
    workflows(events)[0].phases.map((p) => p.members[0].status),
    ['失败', '运行中']
  );
  assert.equal(
    workflows([...events, { type: 'turn/end', data: {} }])[0].phases[1].members[0].status,
    '已中断'
  );
});
test('宿主声明的速度与详略可选，凭据和任意控制字段不出现在菜单', () => {
  const ns = {
    ns: 'codex-subscription',
    value: { speedMode: 'fast', secret: 'hidden' },
    revision: 3,
    schema: {
      uid: 0,
      refs: {
        0: { dict: { speedMode: 1, secret: 3 } },
        1: { type: 'union', list: [2, 4] },
        2: { type: 'const', value: 'fast' },
        3: { type: 'boolean', meta: { role: 'secret' } },
        4: { type: 'const', value: 'standard' },
      },
    },
  };
  const r = preferenceRows({ namespaces: [ns] }, 'openai-codex');
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].choices, ['fast', 'standard']);
  assert.equal(r[0].current, 'fast');
  for (const a of [
    'devices/revoke',
    'session/save-reply',
    'channels/discover',
    'archive/schedule',
    'release/choose',
    'services/preview',
  ])
    assert.throws(() => requireAccess('standard', a), /权限/);
  assert.throws(() => requireAccess('approve', 'session/job-cancel'));
  requireAccess('readonly', 'references/search');
});
test('会话工作树真实创建、清理、恢复，已有修改禁止清理', async (t) => {
  const root = await fixture(t),
    repo = join(root, 'project'),
    trees = join(root, 'trees');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git(
    '-c',
    'user.email=fixture@example.test',
    '-c',
    'user.name=Fixture',
    'commit',
    '-qm',
    'start',
    '--allow-empty'
  );
  const d = { session: 'session-fixture', branch: 'phone-demo' };
  const r = await projectGit(repo, 'bound-create', d, trees);
  await writeFile(join(r.path, 'draft'), 'preserve');
  await assert.rejects(projectGit(repo, 'bound-clean', d, trees));
  assert.equal(await readFile(join(r.path, 'draft'), 'utf8'), 'preserve');
  await rm(join(r.path, 'draft'));
  await projectGit(repo, 'bound-clean', d, trees);
  await assert.rejects(stat(r.path));
  await projectGit(repo, 'bound-restore', d, trees);
  assert.ok((await stat(r.path)).isDirectory());
});
test('候选发布签名、文件摘要、篡改与缺失均可区分', async (t) => {
  const root = await fixture(t),
    feed = join(root, 'release-feed');
  await mkdir(feed);
  const keys = generateKeyPairSync('ed25519');
  const key = join(root, 'sign.pem'),
    bundle = join(root, 'test.tgz'),
    features = join(root, 'features.json');
  await writeFile(key, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }));
  await writeFile(
    join(feed, 'trusted-ed25519.pem'),
    keys.publicKey.export({ format: 'pem', type: 'spki' })
  );
  await writeFile(bundle, 'fixture');
  await writeFile(features, '["手机引用"]');
  const run = (args) =>
    execFileSync(process.execPath, ['scripts/release-candidate.js', ...args], {
      env: { ...process.env, REPLICA_DATA: root, REPLICA_RELEASE_SIGNING_KEY: key },
      stdio: 'pipe',
    });
  assert.equal((await ownRelease(root)).candidate, null);
  run(['publish', bundle, '1.2.3', features]);
  run(['verify']);
  assert.deepEqual((await ownRelease(root)).candidate.features, ['手机引用']);
  await writeFile(bundle, 'changed');
  assert.throws(() => run(['verify', bundle]));
  const path = join(feed, 'signed.json'),
    record = JSON.parse(await readFile(path));
  record.manifest = Buffer.from('{}').toString('base64');
  await writeFile(path, JSON.stringify(record));
  await assert.rejects(ownRelease(root), /签名/);
});
test('离线归档只处理勾选时仍归档的日志，运行宿主挡住搬移', async (t) => {
  const root = await fixture(t),
    home = join(root, 'home'),
    storage = join(home, 'storages'),
    data = join(home, 'sessions', 'group', 'chat'),
    log = join(data, 'session.v4.jsonl');
  await mkdir(storage, { recursive: true });
  await mkdir(data, { recursive: true });
  await writeFile(log, 'fixture');
  await writeFile(
    join(storage, 'workspace.json'),
    JSON.stringify({
      global: { archivedSessionIds: ['session-a'], pinnedSessionIds: [] },
      tables: { workspaces: { x: { sessionIds: ['session-a', 'session-b'] } } },
    })
  );
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  });
  const ctx = {
    get: () => ({
      list: async () => [{ header: { id: 'session-a' }, location: { kind: 'jsonl', path: log } }],
    }),
  };
  assert.equal((await prepareArchiveCleanup(ctx, root, ['session-a'], 'test-revision')).queued, 1);
  await assert.rejects(sweepArchives(root), /退出/);
  const file = join(root, 'archive-maintenance', 'pending.json'),
    plan = JSON.parse(await readFile(file));
  plan.pid = 2000000000;
  await writeFile(file, JSON.stringify(plan));
  assert.equal((await sweepArchives(root)).moved, 1);
  assert.deepEqual(
    JSON.parse(await readFile(join(storage, 'workspace.json'))).tables.workspaces.x.sessionIds,
    ['session-b']
  );
  assert.ok(
    (await readdir(join(storage, 'mobile-archived-logs', 'test-revision'))).some((n) =>
      n.includes('session-a')
    )
  );
});
test('自有 HTTPS 中转只通配对网关，桌面管理保持回环', async (t) => {
  const root = await fixture(t);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=localhost',
      '-keyout',
      'key',
      '-out',
      'cert',
      '-days',
      '1',
    ],
    { cwd: root, stdio: 'pipe' }
  );
  const upstream = createServer((req, res) => {
    res.end(req.url);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const front = publicRelay({
    origin: 'https://mobile.example.test',
    upstreamPort: upstream.address().port,
    tls: { key: await readFile(join(root, 'key')), cert: await readFile(join(root, 'cert')) },
  });
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  t.after(async () => {
    front.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([front, upstream].map((s) => new Promise((r) => s.close(r))));
  });
  const get = (path) =>
    new Promise((resolve, reject) =>
      request(
        {
          hostname: '127.0.0.1',
          port: front.address().port,
          path,
          headers: { host: 'mobile.example.test' },
          ca: undefined,
          rejectUnauthorized: false,
        },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve([res.statusCode, data]));
        }
      )
        .on('error', reject)
        .end()
    );
  assert.deepEqual(await get('/api/m/v1/info'), [200, '/api/m/v1/info']);
  assert.equal((await get('/m/panel/status'))[0], 403);
  assert.equal((await get('/m/%70anel/status'))[0], 403);
  assert.equal((await get('/api/session.export'))[0], 403);
});

test('单项作业和团队开关只作用于选定会话', async (t) => {
  const { extraTools } = await import('../lib/extra-tools.js'),
    root = await fixture(t);
  const calls = [],
    disposers = [];
  const ctx = {
    on: (key, fn) => {
      if (key === 'dispose') disposers.push(fn);
    },
    get: (key) =>
      ({
        jobs: {
          list: () => [
            { id: 'j1', owner: 'a', status: 'running' },
            { id: 'j2', owner: 'b', status: 'running' },
          ],
        },
        jobController: {
          kill: async (r) => {
            calls.push(r);
            return { outcome: 'cancelled' };
          },
        },
        agentTeams: { setEnabled() {} },
        forgePanel: { requestWorktree() {}, cancelWorktree() {}, stopCreation() {}, continueInProject() {} },
        sessionController: { inspect: async () => ({ events: [] }) },
      })[key],
  };
  t.after(() => Promise.all(disposers.map((dispose) => dispose())));
  const extra = extraTools(
    ctx,
    root,
    root,
    { setting: () => undefined },
    async (ns, method, args) => {
      calls.push([ns, method, args]);
      return null;
    },
    async () => ({ agentTeam: { enabled: true } })
  );
  const activity = await extra('session/activity', { session: 'a' });
  assert.equal(activity.team, true);
  assert.deepEqual(
    activity.jobs.map((j) => j.id),
    ['j1']
  );
  await assert.rejects(extra('session/job-cancel', { session: 'a', id: 'j2' }));
  await extra('session/job-cancel', { session: 'a', id: 'j1' });
  await extra('session/team', { session: 'a', enabled: false });
  assert.deepEqual(calls, [
    { sessionId: 'a', jobId: 'j1' },
    ['agentTeams', 'setEnabled', { agentId: 'a', enabled: false }],
  ]);
  const status = await extra('worktree/status',{session:'a'});
  assert.deepEqual(status.actions,['cancel','stop','continue']);
  for (const [op,method] of [['cancel','cancelWorktree'],['stop','stopCreation'],['continue','continueInProject']]) {
    await assert.rejects(extra('worktree/'+op,{session:'a'}),{status:400});
    await extra('worktree/'+op,{session:'a',confirm:true});
    assert.deepEqual(calls.at(-1),['forgePanel',method,{sessionId:'a'}]);
  }
});
