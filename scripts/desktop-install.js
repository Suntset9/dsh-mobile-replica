import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dataRoot } from '../lib/paths.js';

const name = 'dsh-mobile-replica';
const repo = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const profile = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop');
const manifest = join(profile, 'package.json');
const modules = join(profile, 'node_modules');
const link = join(modules, name);
function enableDiscovery() {
  const root=dataRoot();
  mkdirSync(root,{recursive:true,mode:0o700});
  writeFileSync(join(root,'discovery-enabled'),'',{mode:0o600});
}

function install() {
  if (!existsSync(manifest)) throw new Error('请先在这台电脑打开一次 DeepSeek Harness，生成桌面 profile 后再退出安装。');
  try { createRequire(join(repo, 'package.json')).resolve('qrcode'); }
  catch { throw new Error('请先在插件目录运行 pnpm install --frozen-lockfile'); }
  const original = readFileSync(manifest, 'utf8');
  const pkg = JSON.parse(original);
  const bundles = pkg.dsh?.profile?.bundles;
  if (!Array.isArray(bundles)) throw new Error('此桌面 profile 未提供有效的 dsh.profile.bundles');
  const dependency = 'file:' + repo.replaceAll('\\','/');
  const existing = lstatSync(link, { throwIfNoEntry: false });
  if (existing && (!existing.isSymbolicLink() || realpathSync(link) !== repo))
    throw new Error('桌面端已有另一份同名插件，请从原安装目录更新：' + link);
  if (pkg.dependencies?.[name] && pkg.dependencies[name] !== dependency)
    throw new Error('桌面 profile 已登记另一份同名依赖：' + pkg.dependencies[name]);
  const change = !bundles.includes(name) || pkg.dependencies?.[name] !== dependency;
  if (change || !existing) {
    const patch = join(profile, 'cordis.patch.yml');
    if (existsSync(patch) && /^\s*-\s+id:\s*['"]?replica-mobile['"]?\s*$/m.test(readFileSync(patch, 'utf8')))
      throw new Error('旧版曾直接挂载 replica-mobile，请先从桌面 patch 移除旧挂载项，再登记此插件。');
  }
  if (!change && existing) { enableDiscovery(); return console.log('手机网关已挂载：' + repo); }
  mkdirSync(modules, { recursive: true });
  let linked = false;
  const temp = manifest + '.' + randomUUID() + '.tmp';
  try {
    if (change) {
      pkg.dependencies ??= {};
      pkg.dependencies[name] = dependency;
      if (!bundles.includes(name)) bundles.push(name);
      writeFileSync(temp, JSON.stringify(pkg, null, 2) + '\n', { flag: 'wx', mode: statSync(manifest).mode & 0o777 });
    }
    if (!existing) { symlinkSync(repo, link, process.platform === 'win32' ? 'junction' : 'dir'); linked = true; }
    if (change) {
      if (readFileSync(manifest, 'utf8') !== original) throw new Error('桌面配置刚被刷新，请退出 DeepSeek Harness 后重试。');
      const backup = manifest + '.bak-replica-' + randomUUID();
      copyFileSync(manifest, backup, constants.COPYFILE_EXCL);
      renameSync(temp, manifest);
      console.log('桌面配置备份 ' + backup);
    }
  } catch (error) {
    if (linked && lstatSync(link, {throwIfNoEntry:false})?.isSymbolicLink() && realpathSync(link) === repo) rmSync(link);
    throw error;
  } finally { rmSync(temp, { force: true }); }
  enableDiscovery();
  console.log('已安装手机网关。重新打开 DeepSeek Harness，在「手机网关」中配对。');
}

try { install(); } catch (error) { console.error(error.message); process.exitCode = 1; }
