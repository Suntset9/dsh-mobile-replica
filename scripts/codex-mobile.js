import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { keepOnline, panelUrl } from '../lib/codex/lifecycle.js';
import { pathToFileURL } from 'node:url';
import { nextRuntime } from '../lib/codex/activation.js';
import { windows } from '../lib/codex/desktop.js';
import { desktopEndpoint } from '../lib/codex/windows-bridge.js';
import { codexMobileVersion } from '../lib/codex/version.js';

const [action, directory] = process.argv.slice(2);
if (!directory) throw new Error('缺少安装的数据目录');
const root = resolve(directory);
const config = { ...JSON.parse(readFileSync(join(root, 'gateway.json'), 'utf8')), root };
const life = new AbortController();
const stop = () => life.abort();
process.once('SIGTERM', stop);
process.once('SIGINT', stop);

function mcp() {
  const lines = createInterface({ input: process.stdin });
  lines.once('close', stop);
  life.signal.addEventListener('abort', () => lines.close(), { once: true });
  process.stdout.on('error', stop);
  lines.on('line', (line) => {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      return;
    }
    if (r.id == null) return;
    let result;
    if (r.method === 'initialize')
      result = {
        protocolVersion: r.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'codex-mobile', version: codexMobileVersion },
      };
    else if (r.method === 'ping') result = {};
    else if (r.method === 'tools/list')
      result = {
        tools: [
          {
            name: 'gateway_panel',
            description: '本机 Codex 手机网关的配对和设备管理页面地址',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      };
    else if (r.method === 'tools/call' && r.params.name === 'gateway_panel')
      result = { content: [{ type: 'text', text: panelUrl(config.port) }] };
    const response = result ? { result } : { error: { code: -32601, message: 'Method not found' } };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, ...response }) + '\n');
  });
  if (process.env.DSH_CODEX_GATEWAY_CHILD === '1') return;
  return keepOnline(config, life.signal).catch((e) => {
    lines.close();
    throw e;
  });
}

async function launch() {
  if (process.platform === 'darwin' && !config.desktop)
    throw new Error('请在安装时用 --desktop 指定 Codex 桌面应用的 .app 路径');
  const started = Promise.withResolvers();
  const keep = keepOnline(config, life.signal, started.resolve);
  keep.catch(started.reject);
  try {
    await started.promise;
    let child;
    if (process.platform === 'darwin') {
      const args = ['-W'];
      if (config.history === 'desktop') {
        try {
          await promisify(execFile)(config.binary,['app-server','daemon','start'],{
            env:{...process.env,CODEX_HOME:config.codexHome}, timeout:15000, signal:life.signal,
          });
          args.push('--env','CODEX_APP_SERVER_USE_LOCAL_DAEMON=1','--env','CODEX_HOME=' + config.codexHome);
        } catch (error) {
          if (life.signal.aborted) throw error;
          console.error('Codex 共享服务未启动；此窗口仍可使用历史与手机网关。');
        }
      }
      child = spawn('/usr/bin/open', [...args, '-a', config.desktop], { stdio: 'inherit', signal: life.signal });
    } else if (process.platform === 'win32')
      child = windows(
        'Launch',
        { DSH_CODEX_DESKTOP: config.desktop || '', ...(config.history==='desktop'?{
          CODEX_APP_SERVER_WS_URL:desktopEndpoint(config),CODEX_HOME:config.codexHome,
        }:{}) },
        { stdio: 'inherit', signal: life.signal }
      );
    else throw new Error('桌面启动器目前支持 macOS 和 Windows');
    await new Promise((res, rej) => {
      child.once('error', rej);
      child.once('exit', (code) => (code === 0 ? res() : rej(new Error('Codex 桌面启动失败'))));
    });
  } finally {
    stop();
    await keep.catch((e) => {
      if (e.name !== 'AbortError') throw e;
    });
  }
}

try {
  if (action === 'serve') {
    // Each engine owns a distinct data root even when both desktop applications are open.
    process.env.REPLICA_DATA = root;
    if (config.codexHome) process.env.CODEX_HOME = config.codexHome;
    let runtime = await import('../lib/codex/runtime.js');
    const target = nextRuntime(config,codexMobileVersion);
    if (target) {
      try {
        const installed = await import(pathToFileURL(target.module).href);
        if (installed.version === target.version && typeof installed.serve === 'function') runtime = installed;
      } catch { /* The local supervisor can serve and report a failed hot activation. */ }
    }
    try { await runtime.serve(config); }
    catch (error) {
      if (runtime.version === codexMobileVersion) throw error;
      await (await import('../lib/codex/runtime.js')).serve(config);
    }
  } else if (action === 'mcp') await mcp();
  else if (action === 'launch') await launch();
  else throw new Error('未知启动方式');
} catch (e) {
  if (e.name !== 'AbortError') {
    console.error(e.message);
    process.exitCode = 1;
  }
}
