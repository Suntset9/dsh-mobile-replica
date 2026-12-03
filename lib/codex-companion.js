import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { open, rm, stat } from 'node:fs/promises';
import { fingerprint } from '../public/protocol.js';
import { digestToken, tokenPattern } from '../public/computer-routes.js';
import { readStoredJson, saveStoredJson, HttpError } from './store.js';
import { compatibleTools, installForHarness, harnessEntry, writeHarnessEntry } from './codex/harness-install.js';
import { promisify } from 'node:util';
import { stableVersion, compareVersions } from './github-release.js';
import { codexMobileVersion } from './codex/version.js';
import { nominateRuntime, nextRuntime } from './codex/activation.js';
import { entry as bundledEntry } from './codex/lifecycle.js';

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
  const version = readStoredJson(join(plugin,'.codex-plugin','plugin.json'))?.version;
  // A Harness lease can use its newer bundled gateway with the original identity.
  // Native Codex may also be using this installation, so leave its registration alone.
  const useBundle = entry !== harnessEntry(root) && stableVersion.test(version) && compareVersions(codexMobileVersion,version)>0;
  return { command, entry:useBundle ? bundledEntry : entry, bundled:useBundle || entry === harnessEntry(root) };
}

async function inspectService(root) {
  const config = readStoredJson(join(root,'gateway.json'));
  const key = readStoredJson(join(root,'state','identity.json'))?.publicKey;
  if (!key || !Number.isInteger(config?.port) || config.port < 1024 || config.port > 65535) return;
  const url = 'http://127.0.0.1:'+config.port;
  try {
    const response = await fetch(url+'/m/panel/status',{signal:AbortSignal.timeout(900), redirect:'error'});
    if (!response.ok) { await response.body?.cancel(); return; }
    const data = await response.json();
    if (data.service === 'codex-mobile' && data.hostId === await fingerprint(key))
      return {port:config.port,version:data.version,network:data.network?.status, enrolled:data.network?.enrolled,
        transition:data.update?.phase === 'waiting' || data.update?.phase === 'activating' || data.update?.phase === 'failed' ? data.update : undefined};
  } catch { /* Startup and the final lease's shutdown both pass through this state. */ }
}

export function startCodexCompanion({ env = process.env, userHome = homedir(), warn = () => {}, intervalMs = 60_000,
  profilePackage, network, adminPreference, discover = compatibleTools, install = installForHarness, inspect = inspectService } = {}) {
  const explicit = env.DSH_CODEX_MOBILE_DATA;
  const isolated = env.REPLICA_DATA || (env.DSH_HOME && relative(join(userHome, '.dsh'), env.DSH_HOME) !== '');
  if (env.DSH_CODEX_GATEWAY_CHILD === '1' || (!explicit && isolated)) return;
  if (explicit && !isAbsolute(explicit)) {
    warn('DSH_CODEX_MOBILE_DATA 需要使用 Codex Mobile 配置目录的绝对路径'); return;
  }
  const root = resolve(explicit || join(userHome, '.dsh-mobile-codex'));
  const settings = join(root,'harness-service.json'), config = join(root,'gateway.json');
  const manifest = join(root,'marketplace','plugins','codex-mobile','.mcp.json');
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(DSH_|REPLICA_|DEEPSEEK_|ELECTRON_|NODE_OPTIONS$|NODE_PATH$|CODEX_HOME$)/i.test(key)));
  const life = new AbortController();
  let current, lastWarning, flight, revision = 0, retryAt = 0;
  let state = {phase:'checking',message:'正在检查本机 Codex'};
  const pref = () => readStoredJson(settings) || {};
  function save(changes) {
    mkdirSync(root,{recursive:true,mode:0o700});
    saveStoredJson(settings,{...pref(),...changes});
  }
  function release() { current?.child.stdin.end(); current = undefined; }
  function setState(phase,message) { state = {phase,message}; }
  async function provision(allowed) {
    const tools = await discover(childEnv,life.signal);
    if (!allowed()) return;
    mkdirSync(root,{recursive:true,mode:0o700});
    const lockfile = join(root,'harness-install.lock');
    const lock = await open(lockfile,'wx',0o600).catch(async error => {
      if (error.code !== 'EEXIST') throw error;
      const lockStat=await stat(lockfile).catch(()=>null);
      if (lockStat && Date.now()-lockStat.mtimeMs>240000) await rm(lockfile,{force:true});
    });
    if (!lock) { setState('installing','正在等待本机完成登记'); return; }
    try {
      if (!allowed() || (!pref().provisioning && (existsSync(config) || existsSync(manifest)))) return;
      setState('installing','正在登记本机 Codex'); save({provisioning:true});
      writeHarnessEntry(root,profilePackage);
      await install(root,tools,childEnv,life.signal,{localOnly:!network,admin:adminPreference?.()});
      save({provisioning:false});
    } finally { await lock.close(); await rm(lockfile,{force:true}); }
  }
  async function refresh(force=false) {
    if (flight || life.signal.aborted) return flight;
    const rev = revision;
    const allowed = () => rev === revision && !life.signal.aborted;
    flight = (async () => {
      try {
        const prefs = pref();
        if (prefs.enabled === false) { release(); setState('stopped','已停止随 Harness 启动'); return; }
        if (prefs.provisioning || (!existsSync(config) && !existsSync(manifest))) {
          if (!force && Date.now() < retryAt) return;
          setState('checking','正在查找本机 Codex');
          await provision(allowed);
          if (!allowed() || !existsSync(config)) return;
        }
        if (!existsSync(config) || !existsSync(manifest)) throw new Error('已有 Codex Mobile 登记不完整，请通过原安装入口修复');
        const recorded = readStoredJson(manifest)?.mcpServers?.['codex-mobile']?.args?.[0];
        if (recorded === harnessEntry(root)) writeHarnessEntry(root,profilePackage);
        const runtime = await registeredRuntime(root, childEnv, life.signal);
        if (!allowed()) return;
        if (!runtime) { release(); setState('disabled','Codex 中的手机插件已停用，可在 Codex 插件管理器中启用'); return; }
        if (runtime.bundled) nominateRuntime({...readStoredJson(config),root},'harness',bundledEntry,codexMobileVersion);
        if (current?.command !== runtime.command || current.entry !== runtime.entry) {
          release();
          const child = spawn(runtime.command,[runtime.entry,'mcp',root],{cwd:root,env:childEnv,windowsHide:true,stdio:['pipe','ignore','ignore']});
          current={...runtime,child}; child.stdin.on('error',()=>{});
          child.once('error', e => { if (current?.child === child) setState('error','无法启动 Codex 服务：'+e.message); });
          child.once('close', () => {
            if (current?.child === child) { current=undefined; setState('error','Codex 服务已退出，可重试启动'); }
          });
        }
        setState('starting','正在启动 Codex 服务'); lastWarning=undefined;
      } catch (error) {
        if (!allowed()) return;
        retryAt=Date.now()+(error.code==='NO_CODEX' ? intervalMs : 5*60_000);
        setState(error.code==='NO_CODEX'?'missing':'error',error.message);
        if (error.code !== 'NO_CODEX' && lastWarning !== error.message) warn(error.message);
        lastWarning=error.message;
      }
    })().finally(()=>{ flight=undefined; });
    return flight;
  }
  let admitting, admittedSlot;
  async function enroll() {
    if (!network?.admitCompanion || !current || admitting || pref().enabled === false || !readStoredJson(config)?.network) return;
    const keys = readStoredJson(join(root,'state','computer-discovery.json'));
    if (!tokenPattern.test(keys?.writer || '')) return;
    const slot=await digestToken(keys.writer);
    if (slot===admittedSlot || life.signal.aborted) return;
    admitting = true;
    try { if (await network.admitCompanion(slot)) admittedSlot=slot; }
    finally { admitting=false; }
  }
  function check() { void refresh().then(enroll).catch(e=>{if(!life.signal.aborted) warn(e.message);}); }
  check();
  const timer=setInterval(check,intervalMs); timer.unref();
  // The child creates its own directory identity shortly after acquiring its first lease.
  const initial=setTimeout(check,5000); initial.unref();
  const close=()=>{clearInterval(timer);clearTimeout(initial);life.abort();release();};
  close.status=async () => {
    const online=await inspect(root);
    const target = online && stableVersion.test(online.version) && nextRuntime({...readStoredJson(config),root},online.version);
    let message = 'Codex 服务运行中';
    if (target) message = online.transition?.message || (compareVersions(online.version,'0.4.6') < 0
      ? 'v' + target.version + ' 已就绪，旧网关的连接释放后会自动接手'
      : 'v' + target.version + ' 已就绪，网关空闲后自动切换');
    const running = current && online ? {phase:'running',message} : {};
    return {...state,enabled:pref().enabled !== false,...(online ? {online,...running} : {})};
  };
  close.control=async action=>{
    if (!['start','stop'].includes(action)) throw new HttpError(400,'请选择启动或停止');
    revision++; save({enabled:action==='start'});
    if (action==='stop') { release(); setState('stopped','已停止随 Harness 启动'); }
    else { setState('checking','正在检查本机 Codex'); }
    const prior=flight;
    void Promise.resolve(prior).then(()=>refresh(true)).then(enroll).catch(e=>warn(e.message));
    return {accepted:true};
  };
  return close;
}
