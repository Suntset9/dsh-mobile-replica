import test from 'node:test';
import assert from 'node:assert/strict';
import { realpath, mkdtemp, mkdir, writeFile, rm, chmod, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { turnNotifications } from '../lib/turn-notifications.js';
import { createQuestions } from '../lib/questions.js';
import { createApprovals } from '../lib/approvals.js';
import { sessionFacts } from '../lib/insights.js';
import { hostManagement } from '../lib/host-management.js';
import { requireAccess } from '../lib/device-access.js';
import { packagePages } from '../lib/package-pages.js';
import { zipFiles } from '../public/archive.js';
import { createProjectDirectory, projectDirectories, projectDirectory } from '../lib/workspace.js';
import { projectGit } from '../lib/project-git.js';

test('桌面回复和失败推送按会话分开，只摘取公开回复，取消后收起', () => {
  const messages = [];
  const accept = turnNotifications(
    (p) => messages.push(p),
    () => true
  );
  const event = (id, type, data = {}) => accept({ id }, { seq: 4, type, data });
  event('one', 'turn/start');
  event('one', 'assistant/message', {
    message: {
      content: [
        { type: 'thinking', text: 'private' },
        { type: 'text', text: 'reply' },
      ],
    },
  });
  event('two', 'turn/end', { reason: { kind: 'error' } });
  event('one', 'turn/end', { reason: { kind: 'completed' } });
  event('three', 'assistant/message', { message: { content: [{ type: 'text', text: 'unfinished' }] } });
  event('three', 'turn/end', { reason: { kind: 'cancelled' } });
  assert.deepEqual(
    messages.map((m) => m.sessionId),
    ['two', 'one']
  );
  assert.equal(messages[1].body, 'reply');
  assert.match(messages[0].tag, /failure/);
});
test('持续到推送时机的提问、计划评审及工具审批携带正确的会话', async () => {
  const payloads = [];
  const options = { notify: (p) => payloads.push(p), subscribed: () => true };
  const qs = createQuestions({}, options),
    approvals = createApprovals({}, options);
  const requests = ['one', 'two'].map((id, i) => {
    const gate = Promise.withResolvers();
    return {
      gate,
      done: qs.hold(
        {
          agent: { session: { id } },
          questions: [{ id: 'q', question: 'choose', ...(i ? { intent: { kind: 'plan-review' } } : {}) }],
        },
        () => gate.promise
      ),
    };
  });
  const approval = Promise.withResolvers(),
    held = approvals.hold({ sessionId: 'three', toolName: 'fixture' }, () => approval.promise);
  try {
    await delay(260);
    assert.deepEqual(payloads.map((p) => [p.sessionId, p.title]).sort(), [
      ['one', '会话等待你回答'],
      ['three', '工具等待审批'],
      ['two', '计划等待评审'],
    ]);
  } finally {
    for (const r of requests) r.gate.resolve([]);
    approval.resolve('allowed-once');
    await Promise.all([held, ...requests.map((r) => r.done)]);
    qs.close();
    approvals.close();
  }
});
test('工具结果、文件引用与停止位置来自同一轮的事件', () => {
  const e = (seq, type, data) => ({ seq, type, data, time: seq });
  const f = sessionFacts([
    e(1, 'turn/start', { turn: 2 }),
    e(2, 'step/start', { step: 3 }),
    e(3, 'assistant/message', {
      message: {
        content: [
          { type: 'text', text: '[文档](doc.md) ![本地图](<a b.png>) [来源](https://example.test/)' },
          {
            type: 'tool-call',
            id: 'c',
            name: 'edit',
            arguments: { path: 'doc.md', old_string: 'old', new_string: 'new' },
          },
        ],
      },
    }),
    e(4, 'tool/result', { message: { source: { callId: 'c' }, content: [{ type: 'text', text: 'done' }] } }),
    e(5, 'turn/end', { turn: 2, reason: { kind: 'interrupted' } }),
  ]);
  assert.equal(f.edits[0].after, 'new');
  assert.equal(f.lastStop.step, 3);
  assert.equal(f.lastStop.toolFinished, true);
  assert.deepEqual(
    f.artifacts.map((a) => a.path),
    ['a b.png']
  );
  assert.deepEqual(
    f.sources.map((s) => s.path || s.url),
    ['doc.md', 'a b.png', 'https://example.test/']
  );
});
test('插件版本以受信市场元数据为准，更新沿用启用状态，保护两个移动插件', async () => {
  let installed;
  const index = 'https://market.example.invalid/';
  const manager = {
    listBundles: () => [{ name: 'demo', version: '1.0.0', enabled: true, spec: 'sensitive fixture' }],
    installBundle: (spec, options) => {
      installed = { spec, options };
      return { ok: true };
    },
  };
  const market = {
    listIndexes: () => [{ url: index }],
    entry: () => ({
      versions: [
        {
          version: '1.2.0',
          compatibility: { compatible: true },
          install: { spec: 'demo@1.2.0', registry: 'https://registry.example.invalid/' },
        },
        { version: '1.3.0', compatibility: { compatible: false } },
      ],
    }),
  };
  const run = hostManagement(
    { get: (key) => (key === 'pluginManager' ? manager : market) },
    '/tmp',
    '/tmp',
    {}
  );
  const args = { index, name: 'demo', version: '1.2.0', requestId: 'unit' };
  await run('market/install', args);
  assert.equal(installed.spec, 'demo@1.2.0');
  assert.equal(installed.options.enabled, true);
  assert.equal(installed.options.saveExact, true);
  assert.equal(installed.options.registry, 'https://registry.example.invalid/');
  assert.equal((await run('market/status', {})).bundles[0].spec, undefined);
  await assert.rejects(run('market/install', { ...args, version: '1.3.0' }), { status: 400 });
  await assert.rejects(run('market/install', { ...args, index: 'invalid' }), { status: 400 });
  for (const name of ['dsh-mobile-plugin', 'dsh-mobile-replica'])
    await assert.rejects(run('market/remove', { name }), { status: 403 });
});
test('支持更新的宿主接管已安装包的替换，保留精确版本和来源', async () => {
  const index = 'https://market.example.invalid/',
    result = [];
  const manager = {
    listBundles: () => [{ name: 'demo', version: '1.0.0', installed: true }],
    installBundle: () => assert.fail('should use update'),
    updateBundle: (...args) => {
      result.push(args);
      return { result: { application: 'applied' } };
    },
  };
  const market = {
    listIndexes: () => [{ url: index }],
    entry: () => ({
      versions: [
        { version: '1.1.0', source: { type: 'npm' }, install: { spec: 'demo@1.1.0', registry: index } },
      ],
    }),
  };
  const run = hostManagement(
    { get: (key) => ({ pluginManager: manager, pluginMarket: market, hmr: {} })[key] },
    '/tmp',
    '/tmp',
    {}
  );
  assert.equal((await run('market/list', {})).canUpdate, true);
  await run('market/install', { index, name: 'demo', version: '1.1.0', requestId: 'fixture' });
  assert.deepEqual(result, [['demo', '1.1.0', { registry: index, requestId: 'fixture' }]]);
});
test('设备分级限制管理动作与审批', () => {
  requireAccess('readonly', 'session/step');
  requireAccess('approve', 'approval/respond');
  requireAccess('standard', 'session/send');
  requireAccess('full', 'channels/save');
  for (const [tier, op] of [
    ['readonly', 'question/respond'],
    ['approve', 'session/send'],
    ['standard', 'git/push'],
    ['standard', 'market/install'],
  ])
    assert.throws(() => requireAccess(tier, op), { status: 403 });
});
test('从桌面包发现已声明的手机页面，ZIP 保留同名和 UTF-8 文件', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'replica-package-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['@vendor/pkg', 'dsh-mobile-plugin']) {
    const p = join(root, name);
    await mkdir(join(p, 'extensions', 'report'), { recursive: true });
    await writeFile(join(p, 'package.json'), JSON.stringify({ dshMobileExtensions: true }));
  }
  assert.deepEqual(
    [...(await packagePages(root)())].map(([k]) => k),
    ['vendor-pkg-report']
  );
  const zip = join(root, 'files.zip'),
    encoder = new TextEncoder();
  await writeFile(
    zip,
    new Uint8Array(
      await zipFiles([
        { name: 'assets/文件.txt', bytes: encoder.encode('一') },
        { name: '文件.txt', bytes: encoder.encode('二') },
      ]).arrayBuffer()
    )
  );
  assert.match(execFileSync('/usr/bin/unzip', ['-t', zip], { encoding: 'utf8' }), /No errors/);
  assert.equal(execFileSync('/usr/bin/unzip', ['-p', zip], { encoding: 'utf8' }), '一二');
});
test('GitHub 的 PR 与检查按固定参数调用平台工具', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'replica-pr-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shim = join(root, 'gh');
  await writeFile(
    shim,
    '#!/bin/sh\nprintf "%s\\n" "$@" > gh.args\ncase "$2" in list) echo "[]";; view) echo "{}";; create) echo "https://example.invalid/pull/1";; esac\n'
  );
  await chmod(shim, 0o700);
  const path = process.env.PATH;
  process.env.PATH = root + ':' + path;
  t.after(() => {
    process.env.PATH = path;
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  const run = (op, d = {}) => projectGit(root, op, d, root);
  assert.deepEqual((await run('prs')).items, []);
  await run('pr-checks', { number: 5 });
  assert.match(await readFile(join(root, 'gh.args'), 'utf8'), /statusCheckRollup,reviewDecision/);
  await run('review', { number: 5, verdict: 'approve', text: 'fixture' });
  assert.match(await readFile(join(root, 'gh.args'), 'utf8'), /--approve\n--body\nfixture/);
  assert.match(
    (await run('pr-create', { base: 'main', head: 'example', title: 'Demo', body: 'Test' })).url,
    /pull\/1/
  );
  await assert.rejects(run('review', { number: 0 }), { status: 400 });
});


test('工作区目录浏览分批返回直接子目录，限制在管理设备，支持 Mac 主目录路径', async t => {
  const root = await mkdtemp(join(tmpdir(), 'replica-picker-page-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const names = Array.from({ length: 83 }, (_, i) => 'project-' + String(i).padStart(2, '0'));
  await Promise.all(names.map(name => mkdir(join(root, name))));
  await writeFile(join(root, 'not-a-folder'), 'fixture');
  const first = await projectDirectories(root);
  const second = await projectDirectories(first.path, first.next);
  assert.equal(first.folders.length, 80);
  assert.deepEqual([...first.folders, ...second.folders].map(f => f.name), names);
  assert.equal(second.next, null);
  assert.equal(await projectDirectory('~/.'), await realpath(homedir()));
  await assert.rejects(projectDirectory('relative'), { status: 400 });
  await assert.rejects(projectDirectory(join(root, 'not-a-folder')), { status: 400 });
  for (const tier of ['readonly', 'approve', 'standard']) {
    assert.throws(() => requireAccess(tier, 'workspace/directories'), { status: 403 });
    assert.throws(() => requireAccess(tier, 'workspace/register'), { status: 403 });
    assert.throws(() => requireAccess(tier, 'workspace/create-directory'), { status: 403 });
  }
  requireAccess('full', 'workspace/directories');
});

test('创建直属文件夹时并发同名只成功一次，隐藏目录可选，已有内容保留', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'replica-picker-create-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = '.工作 空间';
  const results = await Promise.allSettled([createProjectDirectory(root,name), createProjectDirectory(root,name)]);
  assert.deepEqual(results.filter(r=>r.status==='fulfilled').map(r=>r.value.path),[join(root,name)]);
  assert.deepEqual(results.filter(r=>r.status==='rejected').map(r=>r.reason.status),[409]);
  assert.deepEqual((await projectDirectories(root)).folders,[]);
  assert.deepEqual((await projectDirectories(root,'',true)).folders.map(f=>f.name),[name]);
  await assert.rejects(projectDirectories(root,'','true'),{status:400});
  for (const invalid of ['','  ','.','..','../child','a/b','a\\b','a\u0000b','测'.repeat(86)]) {
    await assert.rejects(createProjectDirectory(root,invalid),{status:400});
  }
  await writeFile(join(root,'existing'),'保留');
  await assert.rejects(createProjectDirectory(root,'existing'),{status:409});
  assert.equal(await readFile(join(root,'existing'),'utf8'),'保留');
  await assert.rejects(createProjectDirectory(join(root,'missing'),'child'),{status:404});
});
