import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rename, rm, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadFile, verifyUpdate } from '../plugin-update.js';
import { readStoredJson, saveStoredJson, HttpError } from '../store.js';

const repo = 'Suntset9/dsh-mobile-replica',
  github = 'https://github.com/' + repo + '/releases';
const api = 'https://api.github.com/repos/' + repo,
  nativeTag = /^codex-v(\d{1,7}\.\d{1,7}\.\d{1,7})$/;
const exec = promisify(execFile);
function compare(a, b) {
  const second = b.split('.').map(Number);
  for (const [i, n] of a.split('.').map(Number).entries()) if (n !== second[i]) return n - second[i];
  return 0;
}

export function codexReleaseCheck(installed, read = fetch, now = Date.now) {
  let result = { installed, url: github },
    next = 0,
    checking;
  async function get(path) {
    const res = await read(api + path, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'codex-mobile' },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error('GitHub ' + res.status);
    }
    return res.json();
  }
  async function check({ force = false } = {}) {
    if (checking) return checking;
    if (!force && now() < next) return result;
    checking = (async () => {
      const refs = await get('/git/matching-refs/tags/codex-v');
      const versions = refs
        .map((r) => nativeTag.exec(String(r.ref).replace(/^refs\/tags\//, ''))?.[1])
        .filter(Boolean)
        .sort((a, b) => compare(b, a));
      const latest = versions[0] || installed;
      if (versions.length) {
        const release = await get('/releases/tags/codex-v' + latest);
        if (release.draft || release.tag_name !== 'codex-v' + latest) throw new Error('发行版尚未发布');
      }
      result = {
        installed,
        latest,
        available: compare(latest, installed) > 0,
        url: versions.length ? github + '/tag/codex-v' + latest : github,
      };
      next = now() + 15 * 60000;
    })()
      .catch(() => {
        result = { ...result, unavailable: true, available: false };
        next = now() + 60000;
      })
      .finally(() => {
        checking = null;
      });
    await checking;
    return result;
  }
  // Concurrent callers must each receive the status object.
  const lookup = async (options) => {
    await check(options);
    return result;
  };
  lookup.snapshot = () => result;
  return lookup;
}

export function codexUpdater({ root, version, check, read = downloadFile, key, install = register, activation = () => null }) {
  const file = join(root, 'codex-update.json'),
    releases = join(root, 'releases');
  let running,
    state = readStoredJson(file) || { phase: 'idle', log: [] };
  if (!['idle', 'failed', 'restart', 'waiting', 'active'].includes(state.phase))
    state = { ...state, phase: 'failed', message: '上次更新中断，可重新安装' };
  function record(phase, message, target = state.target) {
    state = { phase, message, target, log: [...state.log, message].slice(-20) };
    saveStoredJson(file, state);
  }
  async function perform(target) {
    let stage,
      registrationStarted = false;
    try {
      const base = github + '/download/codex-v' + target + '/';
      record('downloading', '正在下载 Codex Mobile ' + target, target);
      const manifest = JSON.parse((await read(base + 'codex-release-signature.json', 16384)).toString());
      const signed = verifyUpdate(manifest, target, key, 'codex-mobile');
      const bytes = await read(base + 'codex-mobile-' + target + '.zip', signed.size);
      if (bytes.length !== signed.size || signed.sha256 !== createHash('sha256').update(bytes).digest('hex'))
        throw new Error('更新包校验不匹配');
      record('verifying', '发行签名和 SHA-256 已验证');
      await mkdir(releases, { recursive: true, mode: 0o700 });
      stage = await mkdtemp(join(releases, '.install-'));
      const archive = join(stage, 'release.zip');
      await writeFile(archive, bytes, { mode: 0o600 });
      const { stdout } = await exec('tar', ['-tf', archive], {
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (
        !stdout
          .trim()
          .split(/\r?\n/)
          .every((s) => /^codex-mobile(?:\/|$)/.test(s) && !s.split('/').includes('..') && !s.includes('\\'))
      )
        throw new Error('更新包文件结构无效');
      await exec('tar', ['-xf', archive, '-C', stage], { windowsHide: true, timeout: 120000 });
      const dest = join(releases, 'codex-mobile-' + target);
      const marker = join(dest, '.release.json');
      const existing = await stat(dest).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (existing) {
        if (readStoredJson(marker)?.sha256 !== signed.sha256) throw new Error('已存在同名但未验证的版本目录');
      } else {
        saveStoredJson(join(stage, 'codex-mobile', '.release.json'), { sha256: signed.sha256 });
        await rename(join(stage, 'codex-mobile'), dest);
      }
      record('installing', '正在登记新版本');
      registrationStarted = true;
      await install(join(dest, 'scripts', 'install-codex.js'), root);
      record('waiting', 'v' + target + ' 已安装，网关空闲后自动切换');
    } catch (error) {
      let message = error.message;
      if (registrationStarted)
        try {
          await install(fileURLToPath(new URL('../../scripts/install-codex.js', import.meta.url)), root);
          message += ' · 已恢复原版本入口';
        } catch {
          message += ' · 请从原版本目录重新登记插件';
        }
      record('failed', message, target);
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true });
    }
  }
  async function start(target) {
    const current = await check();
    if (
      current.unavailable ||
      !current.available ||
      target !== current.latest ||
      !nativeTag.test('codex-v' + target)
    )
      throw new HttpError(409, '请先检查可用的 Codex Mobile 更新');
    if (!running)
      running = perform(target).finally(() => {
        running = null;
      });
    return state;
  }
  function status() {
    if (['restart','waiting'].includes(state.phase) && nativeTag.test('codex-v'+state.target) && compare(version,state.target) >= 0)
      record('active', '网关已切换至 v' + version);
    const transition = activation();
    return transition ? { ...state, ...transition } : state;
  }
  return { status, start, settled: () => running };
}
async function register(entry, root) {
  await exec(process.execPath, [entry, '--data', root], { windowsHide: true, timeout: 120000 });
}
