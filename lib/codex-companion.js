import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Use the registration written by install-codex.js for this user. The Codex
// process reads its own credentials, network settings and pairing identity.
async function registeredRuntime(root, env, signal) {
  const plugin = join(root, 'marketplace', 'plugins', 'codex-mobile');
  const manifest = join(plugin, '.mcp.json'), config = join(root, 'gateway.json');
  if (!existsSync(manifest) || !existsSync(config)) return null;
  const server = JSON.parse(readFileSync(manifest, 'utf8')).mcpServers?.['codex-mobile'];
  const { command, args } = server || {};
  if (typeof command !== 'string' || !isAbsolute(command) || !/^node(?:\.exe)?$/i.test(basename(command)) ||
      !Array.isArray(args) || args.length !== 3 || args[1] !== 'mcp' ||
      typeof args[2] !== 'string' || !isAbsolute(args[2]) || relative(realpathSync(root), realpathSync(args[2])) !== '') {
    throw new Error('Codex Mobile 安装登记无效，请重新运行它的安装器');
  }
  const entry = args[0];
  if (typeof entry !== 'string' || !isAbsolute(entry) || basename(entry) !== 'codex-mobile.js' ||
      basename(dirname(entry)) !== 'scripts' || !existsSync(entry) || !existsSync(command) ||
      JSON.parse(readFileSync(join(dirname(entry), '..', 'package.json'), 'utf8')).name !== 'dsh-mobile-replica') {
    throw new Error('找不到已登记的 Codex Mobile 程序，请重新运行它的安装器');
  }
  // Removing or disabling the Codex plugin deliberately keeps its data and
  // marketplace files on disk. Ask Codex whether this installation is active.
  const { binary, codexHome } = JSON.parse(readFileSync(config, 'utf8'));
  if (typeof binary !== 'string' || !isAbsolute(binary) || typeof codexHome !== 'string' || !isAbsolute(codexHome))
    throw new Error('Codex Mobile 未登记本机的 Codex 配置');
  const { stdout } = await run(binary, ['plugin', 'list', '--marketplace', 'dsh-mobile', '--json'], {
    cwd: root, env: { ...env, CODEX_HOME: codexHome }, signal, timeout: 10_000, windowsHide: true, maxBuffer: 512 * 1024,
  }).catch(() => { throw new Error('无法核对 Codex Mobile 的启用状态，请在本机 Codex 插件管理器检查'); });
  const installed = JSON.parse(stdout).installed?.find(p => p.pluginId === 'codex-mobile@dsh-mobile');
  if (!installed?.installed || !installed.enabled || installed.source?.source !== 'local' ||
      typeof installed.source.path !== 'string' || !isAbsolute(installed.source.path) ||
      relative(realpathSync(plugin), realpathSync(installed.source.path)) !== '') return null;
  return { command, entry };
}

export function startCodexCompanion({ env = process.env, userHome = homedir(), warn = () => {}, intervalMs = 60_000 } = {}) {
  const explicit = env.DSH_CODEX_MOBILE_DATA;
  const isolated = env.REPLICA_DATA || (env.DSH_HOME && relative(join(userHome, '.dsh'), env.DSH_HOME) !== '');
  if (env.DSH_CODEX_GATEWAY_CHILD === '1' || (!explicit && isolated)) return;
  if (explicit && !isAbsolute(explicit)) {
    warn('DSH_CODEX_MOBILE_DATA 需要使用 Codex Mobile 配置目录的绝对路径');
    return;
  }
  const root = resolve(explicit || join(userHome, '.dsh-mobile-codex'));
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(DSH_|REPLICA_|DEEPSEEK_|ELECTRON_|NODE_OPTIONS$|NODE_PATH$|CODEX_HOME$)/i.test(key)));
  const life = new AbortController();
  let current, lastWarning, checking = false;
  function report(message) {
    if (message !== lastWarning) warn(message);
    lastWarning = message;
  }
  function release() {
    // EOF releases only our lease. Other Codex sessions and launchers keep theirs.
    current?.child.stdin.end();
    current = undefined;
  }
  async function refresh() {
    if (checking || life.signal.aborted) return;
    checking = true;
    try {
      const runtime = await registeredRuntime(root, childEnv, life.signal);
      if (life.signal.aborted) return;
      if (current && current.command === runtime?.command && current.entry === runtime?.entry) return;
      release();
      if (!runtime) return;
      const child = spawn(runtime.command, [runtime.entry, 'mcp', root], {
        cwd: root, env: childEnv, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
      });
      current = { ...runtime, child };
      child.stdin.on('error', () => {}); // The child can exit while we close its input.
      child.once('error', error => report('Codex Mobile 启动失败：' + error.message));
      child.once('close', code => {
        if (current?.child !== child) return;
        current = undefined;
        if (code) report('Codex Mobile 已退出，下次检查会重试。可在其配置目录查看 gateway.log');
      });
    } catch (error) {
      release();
      if (!life.signal.aborted) report(error.message);
    } finally {
      checking = false;
    }
  }
  refresh();
  const timer = setInterval(refresh, intervalMs);
  timer.unref();
  return () => { clearInterval(timer); life.abort(); release(); };
}
