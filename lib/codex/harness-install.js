// The native plugin needs a stable entry across pnpm's versioned installations.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { findCodex, windows, run } from './desktop.js';
import { readStoredJson, saveStoredJson } from '../store.js';

const exec = promisify(execFile);
const packageRoot = fileURLToPath(new URL('../../',import.meta.url));
const launcher = `import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const {entry} = JSON.parse(readFileSync(new URL('../runtime.json',import.meta.url),'utf8'));
await import(pathToFileURL(entry).href);
`;
export const harnessEntry = root => join(root,'harness-runtime','scripts','codex-mobile.js');

export function writeHarnessEntry(root, profilePackage) {
  const dir = dirname(dirname(harnessEntry(root)));
  mkdirSync(join(dir,'scripts'), {recursive:true,mode:0o700});
  const source = profilePackage && existsSync(profilePackage) && realpathSync(profilePackage) === realpathSync(packageRoot) ? profilePackage : packageRoot;
  const entry = join(source,'scripts','codex-mobile.js');
  const location = join(dir,'runtime.json');
  if (readStoredJson(location)?.entry !== entry) saveStoredJson(location,{entry});
  const manifest = join(dir,'package.json');
  if (!existsSync(manifest)) saveStoredJson(manifest,{name:'dsh-mobile-replica',type:'module'});
  const dest = harnessEntry(root);
  if (!existsSync(dest) || readFileSync(dest,'utf8') !== launcher) {
    const tmp = dest+'.'+randomUUID(); writeFileSync(tmp,launcher,{mode:0o600}); renameSync(tmp,dest);
  }
}

export async function compatibleTools(env, signal) {
  let binary;
  try { binary = await findCodex(); }
  catch { throw Object.assign(new Error('未找到本机 Codex，安装 Codex 后会自动接入'),{code:'NO_CODEX'}); }
  const options = {env, signal,timeout:12000,windowsHide:true,maxBuffer:1024*1024};
  try { await exec(binary,['plugin','list','--help'],options); }
  catch { throw new Error('本机 Codex 缺少插件管理命令，请更新 Codex'); }
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  const resources = process.resourcesPath || dirname(dirname(process.execPath));
  const candidates = new Set([process.execPath,join(resources,'runtime','bin',name),
    join(resources,'runtime','primary-runtime','dependencies','node','bin',name),
    ...['Codex','ChatGPT'].map(app=>'/Applications/'+app+'.app/Contents/Resources/cua_node/bin/node'),
    ...String(env.PATH || env.Path || '').split(delimiter).filter(isAbsolute).map(p=>join(p,name))]);
  async function usable(node) {
    if (!node || basename(node).toLowerCase() !== name || !existsSync(node)) return false;
    try { return parseInt((await exec(node,['--version'],options)).stdout.trim().slice(1)) >= 24; }
    catch { return false; }
  }
  for (const node of candidates) if (await usable(node)) return {binary,node};
  if (process.platform === 'win32') {
    const node = await run(windows('FindNode', {}, {signal,stdio:['ignore','pipe','ignore']})).catch(()=>null);
    if (await usable(node)) return {binary,node};
  }
  throw new Error('未找到 Node.js 24，请更新 Codex 或安装 Node.js 24');
}

export async function installForHarness(root, tools, env, signal, {localOnly,admin}) {
  const args = [join(packageRoot,'scripts','install-codex.js'),'--from-harness','--data',root,'--codex',tools.binary];
  if (localOnly) args.push('--local-only');
  if (admin === null || admin?.scope === 'chat') args.push('--initial-admin',admin === null ? 'off' : 'chat');
  try { await exec(tools.node,args,{env,signal,timeout:120000,windowsHide:true,maxBuffer:1024*1024}); }
  catch { throw new Error('Codex 插件登记失败，请确认本机 Codex 可用后重试'); }
}
