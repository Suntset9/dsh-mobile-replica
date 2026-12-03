import { createHmac } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readStoredJson, saveStoredJson } from '../store.js';
import { compareVersions, stableVersion } from '../github-release.js';

const sources = ['standalone', 'harness'];
const file = (root, source) => join(root, 'codex-runtime-' + source + '.json');
const signature = (config, source, path, version) => createHmac('sha256', config.key)
  .update(JSON.stringify(['codex-runtime/1', realpathSync(config.root), source, path, version])).digest('hex');

// Only a successfully registered local installer or the enabled Harness bundle nominates code.
// Never load a path supplied by a panel request, a release lookup or a phone.
export function nominateRuntime(config, source, entry, version) {
  if (!sources.includes(source) || !stableVersion.test(version)) throw new Error('Codex 版本登记无效');
  const module = realpathSync(join(dirname(entry), '..', 'lib', 'codex', 'runtime.js'));
  const mac = signature(config, source, module, version);
  const dst = file(config.root, source);
  if (readStoredJson(dst)?.mac !== mac) saveStoredJson(dst, { module, version, mac });
}

export function nextRuntime(config, current) {
  let best;
  for (const source of sources) {
    const item = readStoredJson(file(config.root, source));
    if (!stableVersion.test(item?.version) || compareVersions(item.version, best?.version || current) <= 0 ||
        typeof item.module !== 'string' || !isAbsolute(item.module) ||
        item.mac !== signature(config, source, item.module, item.version) || !existsSync(item.module)) continue;
    best = item;
  }
  return best;
}

// The loopback listener, LAN/public routes, Windows desktop transport and desktop leases
// belong to the supervisor. Only the versioned mobile engine changes underneath them.
export function engineSwitcher(config, context, initial) {
  let active = initial, switching, pending, rejected, retryAfter = 0, stopped = false, draining = false;
  let calls = 0;
  const status = () => pending && { target: pending.version, phase: pending.phase, message: pending.message };
  const install = (pkg) => pkg.startEngine(config, { ...context, activation:status });
  const failed = (target, error) => {
    rejected = target.mac;
    retryAfter = Date.now() + 60000;
    pending = { ...target, phase:'failed', message:'切换 v' + target.version + ' 失败，继续使用 v' +
      active.version + '。' + error.message };
  };
  async function advance() {
    const target = nextRuntime(config, active.version);
    if (!target) { pending = undefined; return; }
    if (target.mac === rejected && Date.now() < retryAfter) return;
    pending = { ...target, phase:'waiting', message:'v' + target.version + ' 已就绪，当前任务结束后自动切换' };
    if (calls || active.engine.busy()) return;
    let pkg;
    try {
      pkg = await import(pathToFileURL(target.module).href);
      if (pkg.version !== target.version || typeof pkg.startEngine !== 'function')
        throw new Error('已登记版本和网关模块不匹配');
    } catch (error) { failed(target,error); return; }
    // Recheck after the asynchronous import. No new work is admitted between this check and the swap.
    if (stopped || calls || active.engine.busy() || nextRuntime(config,active.version)?.mac !== target.mac) return;
    pending.phase = 'activating'; pending.message = '正在切换至 v' + target.version;
    draining = true;
    try {
      active.engine.close();
      const engine = await install(pkg);
      active = { ...pkg, engine };
      pending = undefined;
      context.network?.setVersion(pkg.version);
    } catch (error) {
      active.engine = await install(active);
      failed(target,error);
    } finally { draining = false; }
  }
  return {
    async start() { active.engine = await install(initial); },
    check() {
      if (!stopped && !switching) switching = advance().finally(() => { switching = undefined; });
      return switching;
    },
    async handle(req, res) {
      // Requests arriving in the brief cutover wait for the selected engine exactly once.
      if (draining) await switching.catch(() => {});
      if (res.destroyed || req.aborted) return;
      if (stopped || !active.engine) {
        res.writeHead(503, { 'Retry-After':'1', 'Cache-Control':'no-store', 'Content-Type':'application/json' })
          .end(JSON.stringify({error:'本机网关正在启动'}));
        return;
      }
      // Long-lived read-only event streams are reconnected by the paired client using its cursor.
      const stream = /^\/api\/m\/v1\/(?:events|events\/stream)(?:\?|$)/.test(req.url);
      if (!stream) calls++;
      try { await active.engine.handle(req,res); }
      finally { if (!stream) calls--; }
    },
    busy: () => !!switching || calls > 0 || !!active.engine?.busy(),
    async close() { stopped = true; try { await switching; } finally { active.engine?.close(); } },
  };
}
