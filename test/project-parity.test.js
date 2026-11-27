import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { projectGit } from '../lib/project-git.js';
import { channelSettings } from '../lib/channels.js';
import { adminTools } from '../lib/mobile-admin.js';
import { createExtensions } from '../lib/extensions.js';
import { stateRoot } from '../lib/paths.js';
const temp = async (t) => {
  const p = await mkdtemp(join(tmpdir(), 'replica-project-parity-'));
  t.after(() => rm(p, { recursive: true, force: true }));
  return p;
};
test('PR 合并绑定提交，评审人、已读文件和检查绑定对应 PR', async (t) => {
  const dir = await temp(t),
    bin = join(dir, 'bin'),
    log = join(dir, 'args.jsonl');
  await mkdir(bin);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  await writeFile(
    join(bin, 'gh'),
    '#!' +
      process.execPath +
      '\n' +
      "const fs=require('node:fs'),args=process.argv.slice(2);fs.appendFileSync(" +
      JSON.stringify(log) +
      ",JSON.stringify(args)+'\\n');" +
      "if(args[0]==='pr'&&args[1]==='view')console.log(JSON.stringify({id:'PR_1',headRefOid:'head',isDraft:true,files:[{path:'src/a.js'}],statusCheckRollup:[{detailsUrl:'https://github.com/example/repo/actions/runs/41/job/2'}]}));",
    { mode: 0o700 }
  );
  const path = process.env.PATH;
  process.env.PATH = bin + ':' + path;
  t.after(() => {
    process.env.PATH = path;
  });
  const run = (op, extra = {}) =>
    projectGit(dir, 'pr-' + op, { number: 1, head: 'head', confirm: true, ...extra }, dir);
  assert.deepEqual((await run('detail')).runs, ['41']);
  await assert.rejects(run('merge', { head: 'old' }), /确认/);
  await assert.rejects(run('rerun', { run: '42' }), /不属于/);
  for (const [op, args] of [
    ['ready', {}],
    ['merge', {}],
    ['reviewers', { login: 'reviewer-1' }],
    ['rerun', { run: '41' }],
    ['viewed', { path: 'src/a.js' }],
  ])
    await run(op, args);
  const commands = (await readFile(log, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(commands.some((c) => c.join(' ') === 'pr merge 1 --squash --match-head-commit head'));
  assert.ok(commands.some((c) => c.join(' ') === 'run rerun 41 --failed'));
  assert.ok(commands.some((c) => c.includes('path=src/a.js')));
});
test('渠道发现使用保存的端点，能力按修订号应用，配置导出不带凭据', async () => {
  const id = 'replica-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const stored = {
    baseURL: 'https://fixture.example.test/v1',
    displayName: 'Fixture',
    api: 'openai-completions',
    apiKeyEnv: 'PRIVATE_REF',
    models: [{ id: 'm', reasoningEfforts: { low: 'minimal' } }],
  };
  let change;
  const ctx = {
    get: (s) =>
      ({
        settingsController: {
          describe: async () => ({
            namespaces: [{ ns: 'llm-pi-ai', revision: 4, value: { providers: { [id]: stored } } }],
          }),
          mutate: async (_ns, patch, rev) => {
            assert.equal(rev, 4);
            change = patch;
          },
        },
        credentials: {},
        llm: {
          discoverModels: async (ns, req) => {
            assert.equal(ns, 'llm-pi-ai');
            assert.equal(req.baseURL, stored.baseURL);
            return [{ id: 'new', name: 'New' }];
          },
        },
      })[s],
  };
  const store = {};
  const data = { id, revision: 4, baseUrl: 'https://ignored.example.test' };
  assert.ok(!JSON.stringify(await channelSettings(ctx, 'config', {}, store)).includes('PRIVATE_REF'));
  assert.equal((await channelSettings(ctx, 'discover', data, store)).items[0].id, 'new');
  await channelSettings(
    ctx,
    'caps',
    { ...data, model: 'm', contextWindow: 16000, maxTokens: 800, vision: true, efforts: ['low', 'high'] },
    store
  );
  assert.deepEqual(change[0].value[0].input, ['text', 'image']);
  assert.deepEqual(change[0].value[0].reasoningEfforts, { low: 'minimal', high: 'high' });
  await assert.rejects(channelSettings(ctx, 'caps', { ...data, revision: 1 }, store), /变化/);
});
test('电脑收件箱只清过期文件，开发包保留子目录，预览只取 Mac 登记的服务', async (t) => {
  const root = await temp(t),
    inbox = join(stateRoot(join(root, 'home')), 'inbox', '2020-01-01');
  await mkdir(inbox, { recursive: true });
  for (const name of ['old.txt', 'new.txt']) await writeFile(join(inbox, name), name);
  await utimes(join(inbox, 'old.txt'), new Date(0), new Date(0));
  let dispose;
  const prefs = new Map(),
    run = adminTools({ on: (_, f) => (dispose = f) }, root, {
      setting: (k, v) => (v === undefined ? prefs.get(k) : prefs.set(k, v) && v),
    });
  t.after(() => dispose());
  assert.equal((await run('inbox/list', {})).total, 2);
  assert.equal((await run('inbox/clean', { days: 7, confirm: true })).removed, 1);
  assert.equal(await readFile(join(inbox, 'new.txt'), 'utf8'), 'new.txt');
  await run('inbox/retention', { days: 30, confirm: true });
  assert.equal((await run('inbox/list', {})).auto, 30);
  const ext = join(root, 'extensions', 'demo');
  await mkdir(join(ext, 'assets'), { recursive: true });
  await writeFile(join(ext, 'manifest.json'), '{}');
  await writeFile(join(ext, 'assets', 'page.css'), 'a{}');
  await writeFile(join(ext, '.env'), 'fixture');
  const files = (
    await createExtensions({ dirs: [join(root, 'extensions')], stateRoot: root }).bundle('demo')
  ).files;
  assert.deepEqual(files.map((f) => f.name).sort(), ['assets/page.css', 'manifest.json']);
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<h1>Preview</h1>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await writeFile(
    join(root, 'mobile-services.json'),
    JSON.stringify([
      { id: 'demo', kind: 'preview', name: '本地预览', url: 'http://127.0.0.1:' + server.address().port },
    ])
  );
  assert.ok(!(await run('services/list', {})).items[0].url);
  assert.equal((await run('services/preview', { id: 'demo' })).body, '<h1>Preview</h1>');
  await assert.rejects(run('services/preview', { id: 'elsewhere' }), /未登记/);
});
