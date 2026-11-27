import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createExtensions } from '../lib/extensions.js';
import { createGateway } from '../lib/gateway.js';
import { createStore } from '../lib/store.js';
import { stateRoot, workspaceRoot } from '../lib/paths.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'replica-ext-'));
  const dirs = join(root, 'extensions');
  const demo = join(dirs, 'demo');
  await mkdir(join(demo, 'assets'), { recursive: true });
  await writeFile(join(demo, 'manifest.json'), JSON.stringify({
    apiVersion: 1, name: '演示扩展', version: '1.2.3',
    capabilities: ['storage', 'content.read', 'host.data'],
  }));
  await writeFile(join(demo, 'index.html'), '<!doctype html><title>demo</title><script src="assets/app.js"></script>');
  await writeFile(join(demo, 'assets', 'app.js'), 'console.log(1)');
  await writeFile(join(root, 'secret.txt'), '不该被读到');
  await symlink(join(root, 'secret.txt'), join(demo, 'leak.txt')).catch(() => {});
  return { root, dirs, demo };
}

test('扩展清单与 manifest 校验', async () => {
  const { root, dirs } = await fixture();
  const extensions = createExtensions({ dirs: [dirs, join(root, 'missing')], stateRoot: join(root, 'state') });
  const list = await extensions.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].slug, 'demo');
  assert.equal(list[0].name, '演示扩展');
  assert.deepEqual(list[0].consent, ['host.data']);
  assert.deepEqual(list[0].capabilities, ['storage', 'content.read', 'host.data']);
  assert.deepEqual(await extensions.list().then(l => l[0].granted), []);

  await mkdir(join(dirs, 'bad-json')); await writeFile(join(dirs, 'bad-json', 'manifest.json'), '{oops');
  await mkdir(join(dirs, 'bad-cap')); await writeFile(join(dirs, 'bad-cap', 'manifest.json'), '{"capabilities":["root.shell"]}');
  const two = await createExtensions({ dirs, stateRoot: join(root, 'state') });
  assert.equal((await two.list()).length, 1, '坏 manifest 的扩展不出现');
  await assert.rejects(two.meta('bad-cap'), /manifest.json 不合规/);
  await assert.rejects(two.meta('../etc'), /扩展名不合法/);
  await rm(root, { recursive: true, force: true });
});

test('扩展静态文件与越界防护', async () => {
  const { root, dirs } = await fixture();
  const extensions = createExtensions({ dirs, stateRoot: join(root, 'state') });
  const index = await extensions.file('demo', 'index.html');
  assert.match(index.type, /text\/html/);
  assert.match(await import('node:fs/promises').then(fs => fs.readFile(index.path, 'utf8')), /demo/);
  await assert.rejects(extensions.file('demo', '../../secret.txt'), /不能读取扩展目录之外/);
  await assert.rejects(extensions.file('demo', '/etc/passwd'), /不能读取扩展目录之外/);
  await assert.rejects(extensions.file('demo', 'leak.txt'), /符号链接|不能读取/);
  await assert.rejects(extensions.file('demo', 'nope.txt'), /文件不存在/);
  await assert.rejects(extensions.file('nothing', 'index.html'), /没有这个扩展/);
  await rm(root, { recursive: true, force: true });
});

test('授权只接受 manifest 声明过的能力，且可撤销', async () => {
  const { root, dirs } = await fixture();
  const extensions = createExtensions({ dirs, stateRoot: join(root, 'state') });
  await assert.rejects(extensions.grant('demo', ['net.fetch']), /没有声明这些能力/);
  assert.deepEqual(await extensions.grant('demo', ['host.data']), { slug: 'demo', granted: ['host.data'] });
  assert.deepEqual((await extensions.meta('demo')).granted, ['host.data']);
  assert.deepEqual(await extensions.grant('demo', ['storage', 'host.data']), { slug: 'demo', granted: ['storage', 'host.data'] });
  assert.deepEqual(await extensions.revoke('demo'), { slug: 'demo', granted: [] });
  await rm(root, { recursive: true, force: true });
});

test('网关托管 /ext/ 静态页并拒绝越界', async () => {
  const { root, dirs } = await fixture();
  const home = join(root, 'home');
  const store = await createStore(stateRoot(home), { workspace: workspaceRoot(home) });
  const extensions = createExtensions({ dirs, stateRoot: stateRoot(home) });
  const gw = createGateway(store, { }, null, extensions);
  const server = createServer((req, res) => gw.handle(req, res));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(base + '/ext/demo/index.html');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    assert.match(await page.text(), /<title>demo<\/title>/);
    const asset = await fetch(base + '/ext/demo/assets/app.js');
    assert.match(asset.headers.get('content-type'), /javascript/);
    const traversal = (await fetch(base + '/ext/demo/../secret.txt')).status;
    assert.ok([400, 403, 404].includes(traversal), '路径穿越必须被挡住，实际 ' + traversal);
    assert.equal((await fetch(base + '/ext/demo/missing.js')).status, 404);
    assert.equal((await fetch(base + '/ext/unknown/index.html')).status, 404);
    assert.equal((await fetch(base + '/ext/demo/index.html', { method: 'POST' })).status, 405);
  } finally { gw.close(); server.close(); await rm(root, { recursive: true, force: true }); }
});
