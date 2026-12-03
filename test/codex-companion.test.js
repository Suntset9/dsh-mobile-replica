import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startCodexCompanion } from '../lib/codex-companion.js';

test('Harness discovers a later Codex Mobile install, checks its registration and releases its own child', async t => {
  const userHome = await mkdtemp(join(tmpdir(), 'harness-codex-'));
  t.after(() => rm(userHome, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  const root = join(userHome, '.dsh-mobile-codex');
  const env = { ...process.env, HOME:userHome, USERPROFILE:userHome, DSH_HOME: join(userHome, '.dsh'), REPLICA_DATA: '', DSH_CODEX_GATEWAY_CHILD: '',
    DSH_CODEX_MOBILE_DATA: '', DEEPSEEK_API_KEY: 'fixture-only', NODE_OPTIONS: '--no-warnings' };
  assert.equal(startCodexCompanion({ userHome, env: { ...env, REPLICA_DATA: join(userHome, 'isolated') } }), undefined);
  const warnings = [];
  const close = startCodexCompanion({ userHome, env, discover:async()=>{throw Object.assign(new Error('fixture: no Codex installed'),{code:'NO_CODEX'});}, intervalMs: 50, warn: msg => warnings.push(msg) });
  t.after(close);
  const scripts = join(userHome, 'installation with spaces', 'scripts');
  const registration = join(root, 'marketplace', 'plugins', 'codex-mobile');
  await Promise.all([mkdir(registration, { recursive: true }), mkdir(scripts, { recursive: true })]);
  await writeFile(join(root, 'gateway.json'), JSON.stringify({ binary: process.execPath, codexHome: userHome }));
  // Node runs this local fixture for "plugin list" in place of the Codex CLI.
  await writeFile(join(root, 'plugin'), `const fs = require('node:fs'), path = require('node:path');
    if (process.argv.slice(2).join(' ') !== 'list --marketplace dsh-mobile --json') process.exit(1);
    const plugin = { pluginId:'codex-mobile@dsh-mobile', installed:true, enabled:fs.existsSync('enabled'),
      source:{source:'local', path:path.resolve('marketplace/plugins/codex-mobile')} };
    console.log(JSON.stringify({installed:[plugin]}));`);
  await writeFile(join(root, 'enabled'), '');
  await writeFile(join(scripts, '..', 'package.json'), JSON.stringify({ name: 'dsh-mobile-replica', type: 'module' }));
  const entry = join(scripts, 'codex-mobile.js');
  await writeFile(entry, `import {appendFileSync} from 'node:fs';
    const mark = event => appendFileSync('events', JSON.stringify(event) + '\\n');
    mark([process.argv.slice(2), process.env.DEEPSEEK_API_KEY, process.env.NODE_OPTIONS]);
    process.stdin.resume(); process.stdin.on('end', () => mark('closed'));`);
  const writeRegistration = mode => writeFile(join(registration, '.mcp.json'), JSON.stringify({
    mcpServers: { 'codex-mobile': { command: process.execPath, args: [entry, mode, root] } },
  }));
  const events = async () => (await readFile(join(root, 'events'), 'utf8').catch(() => '')).trim()
    .split('\n').filter(Boolean).map(line => JSON.parse(line));
  async function until(predicate) {
    for (let i = 0; i < 100; i++) {
      if (await predicate()) return;
      await delay(25);
    }
    assert.fail('Codex Mobile registration or shutdown was not observed');
  }
  await writeRegistration('launch');
  await until(() => warnings.length > 0);
  assert.deepEqual(await events(), []);
  await writeRegistration('mcp');
  await until(async () => (await events()).length > 0);
  const started = [[['mcp', root], null, null]];
  assert.deepEqual(await events(), started);
  await rm(join(root, 'enabled'));
  await until(async () => (await events()).includes('closed'));
  await writeFile(join(root, 'enabled'), '');
  await until(async () => (await events()).length === 3);
  close();
  await until(async () => (await events()).length === 4);
  assert.deepEqual(await events(), [...started, 'closed', ...started, 'closed']);
});
