import { mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataRoot, dshHome, workspaceRoot } from '../lib/paths.js';
import { relocate } from '../lib/relocate.js';
import { modelPatches } from '../lib/desktop-model.js';

const root = dataRoot();
const home = dshHome(root);
const workspace = workspaceRoot(home);
const moved = relocate(root, home);
if (moved.length) console.log('已迁移旧数据布局：' + moved.join('、'));
const profile = join(home, 'profiles', 'replica');
const port = Number(process.env.REPLICA_PORT || 3081);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('REPLICA_PORT 无效');
for (const dir of [root, profile, workspace]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const manifest = { name: 'replica-profile', private: true, dsh: { profile: {
  bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
} } };
try {
  writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
} catch (error) { if (error.code !== 'EEXIST') throw error; }
const entry = fileURLToPath(new URL('../lib/plugin.js', import.meta.url));
const overlay = join(root, 'replica.patch.yml');
const model = modelPatches(root);
const patches = [
  ...model.patches,
  { id: 'web-runtime', config: { openBrowser: false, printUrl: false } },
  { insert: [{ id: 'replica-mobile', name: entry }] },
];
writeFileSync(overlay, JSON.stringify(patches), { mode: 0o600 });
const command = process.env.REPLICA_DSH_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const child = spawn(command, ['--profile', 'replica', '--patch', overlay,
  '--no-open', '--host', '127.0.0.1', '--port', String(port)], {
  cwd: workspace, stdio: 'inherit',
  env: { ...process.env, ...model.env, DSH_HOME: home, REPLICA_DATA: root, DSH_TELEMETRY_DISABLED: '1' },
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', error => { console.error('DSH 启动失败：', error.message); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
console.log('本地移动入口 http://127.0.0.1:' + port + '/m/');
