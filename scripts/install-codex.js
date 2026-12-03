import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import {createServer} from 'node:net';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createStore, readStoredJson, saveStoredJson } from '../lib/store.js';
import { defaultDesktop, findCodex, run, writeShortcut } from '../lib/codex/desktop.js';
import { harnessEntry } from '../lib/codex/harness-install.js';
import { entry, panelUrl } from '../lib/codex/lifecycle.js';
import { nominateRuntime } from '../lib/codex/activation.js';
import { pluginId } from '../lib/codex/rpc.js';
import { codexMobileVersion } from '../lib/codex/version.js';

const { values } = parseArgs({
  options: {
    data: { type: 'string' },
    codex: { type: 'string' },
    desktop: { type: 'string' },
    workspace: { type: 'string', multiple: true },
    port: { type: 'string' },
    sandbox: { type: 'string' },
    'chatgpt-dns': { type: 'string' },
    history: { type: 'string' },
    'local-only': { type: 'boolean' },
    'from-harness': { type: 'boolean' },
    'initial-admin': { type: 'string' },
    'enable-network': { type: 'boolean' },
  },
});
if (+process.versions.node.split('.')[0] < 24) throw new Error('请使用 Node.js 24 或更新版本');
await import('../lib/codex/runtime.js').catch((e) => {
  throw new Error('请先在副本目录运行 pnpm install --frozen-lockfile。' + e.message);
});
const root = resolve(values.data || join(homedir(), '.dsh-mobile-codex'));
mkdirSync(root, { recursive: true, mode: 0o700 });
const file = join(root, 'gateway.json');
const backup = readStoredJson(file);
const profile = resolve(backup?.codexHome || join(homedir(), '.codex'));
const codexHome = process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : profile;
if (backup && codexHome !== profile)
  throw new Error('这个网关已配对到另一份 Codex 配置。请为当前配置指定独立的 --data 目录。');
const previousBinary = backup?.binary && existsSync(backup.binary) ? backup.binary : undefined;
const binary = realpathSync(values.codex || previousBinary || (await findCodex()));
const call = (...args) =>
  run(
    spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
      env: { ...process.env, CODEX_HOME: codexHome },
    })
  );
await call('--version');
async function availablePort(preferred) {
  const server=createServer();
  const port=await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen({host:'127.0.0.1',port:preferred,exclusive:true},()=>resolve(server.address().port));
  });
  await new Promise(resolve=>server.close(resolve));
  return port;
}
let port = Number(values.port || backup?.port || 17861);
if (values['from-harness'] && !backup && !values.port) {
  try { port = await availablePort(port); }
  catch (e) { if (e.code !== 'EADDRINUSE') throw e; port = await availablePort(0); }
}
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('端口范围为 1024–65535');
const sandbox = values.sandbox || backup?.sandbox || 'read-only';
if (!['read-only', 'workspace-write'].includes(sandbox))
  throw new Error('沙箱只支持 read-only 或 workspace-write');
const chatgptDns = values['chatgpt-dns'] ?? backup?.chatgptDns ?? 'system';
const history = values.history ?? backup?.history ?? (backup ? 'gateway' : 'desktop');
if (!['gateway', 'desktop'].includes(history)) throw new Error('会话来源只支持 gateway 或 desktop');
if (!['system', 'cloudflare'].includes(chatgptDns)) throw new Error('ChatGPT DNS 只支持 system 或 cloudflare');
if (values['local-only'] && values['enable-network']) throw new Error('请选择一种网络模式');
const paths = values.workspace || backup?.workspaces || [join(root, 'workspace')];
if (!values.workspace && !backup) mkdirSync(paths[0], { recursive: true, mode: 0o700 });
const workspaces = [
  ...new Set(
    paths.map((path) => {
      const dir = realpathSync(resolve(path));
      if (!statSync(dir).isDirectory()) throw new Error('工作区必须是目录');
      return dir;
    })
  ),
];
const desktop = values.desktop ? realpathSync(resolve(values.desktop)) : backup?.desktop || defaultDesktop();
const config = {
  binary,
  desktop,
  port,
  workspaces,
  sandbox,
  chatgptDns,
  history,
  ...(backup?.desktopTransport==='websocket' ? {desktopTransport:'websocket'} : {}),
  key: backup?.key || randomBytes(32).toString('hex'),
  codexHome,
  network: values['local-only'] ? false : values['enable-network'] ? true : (backup?.network ?? true),
};
const market = join(root, 'marketplace'),
  plugin = join(market, 'plugins', 'codex-mobile');
function manifest(base, name, data) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  saveStoredJson(join(base, name), data);
}
manifest(join(market, '.agents', 'plugins'), 'marketplace.json', {
  name: 'dsh-mobile',
  interface: { displayName: 'DSH Mobile' },
  plugins: [
    {
      name: 'codex-mobile',
      category: 'Productivity',
      source: { source: 'local', path: './plugins/codex-mobile' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    },
  ],
});
manifest(join(plugin, '.codex-plugin'), 'plugin.json', {
  name: 'codex-mobile',
  version: codexMobileVersion,
  description: '让 iPhone 主屏幕连接本机 Codex',
  mcpServers: './.mcp.json',
});
manifest(plugin, '.mcp.json', {
  mcpServers: { 'codex-mobile': { command: process.execPath, args: [values['from-harness'] ? harnessEntry(root) : entry, 'mcp', root] } },
});
if (!backup && values['from-harness'] && values['initial-admin']) {
  const store = await createStore(join(root,'state'),{workspace:workspaces[0]});
  if (store.setting('githubAdminChat') === undefined) {
    const {chatOwner} = await import('../public/admin-chat-policy.js');
    store.setting('githubAdminChat',values['initial-admin'] === 'chat'
      ? {owner:chatOwner.id,scope:'chat',generation:randomBytes(32).toString('base64url'),manual:true} : null);
  }
}
saveStoredJson(file, config);
await call('plugin', 'marketplace', 'add', market, '--json');
await call('plugin', 'add', pluginId, '--json');
const shortcut = !values['from-harness'] && await writeShortcut({ ...config, root });
nominateRuntime({...config,root}, values['from-harness'] ? 'harness' : 'standalone', entry, codexMobileVersion);
console.log('已安装 Codex 手机插件。新建或恢复会话后可在本机打开配对面板。\n' + panelUrl(port));
if (shortcut) console.log('停在首页时使用的桌面启动入口\n' + shortcut);
