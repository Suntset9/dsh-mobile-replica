// The desktop installs only an owner-signed asset from the stable release of this repository.
import {createHash,createPublicKey,verify,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,readFileSync} from 'node:fs';
import {cp,mkdir,mkdtemp,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {HttpError,readStoredJson,saveStoredJson} from './store.js';

const exec = promisify(execFile);
const name = 'dsh-mobile-replica';
const download = 'https://github.com/Suntset9/'+name+'/releases/download/v';
const trust = createPublicKey(readFileSync(new URL('./release-public.pem',import.meta.url)));
const checkout = fileURLToPath(new URL('..',import.meta.url));
const cap = 48*1024*1024;
const stable = /^\d{1,7}\.\d{1,7}\.\d{1,7}$/;
export function verifyUpdate(record,version,key=trust,expectedName=name) {
  const manifest=Buffer.from(record.manifest,'base64');
  if (!verify(null,manifest,key,Buffer.from(record.signature,'base64'))) throw new Error('更新包签名不匹配');
  const info=JSON.parse(manifest);
  if (info.name!==expectedName || !stable.test(version) || info.version!==version || !/^[a-f0-9]{64}$/.test(info.sha256) ||
      !Number.isSafeInteger(info.size) || info.size<1 || info.size>cap) throw new Error('签名清单与目标版本不符');
  return info;
}
export async function downloadFile(url,limit) {
  const res=await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(120000),
    headers:{'User-Agent':name}});
  if (!res.ok || Number(res.headers.get('content-length'))>limit) {
    await res.body?.cancel();throw new Error('GitHub 发行文件不可用（HTTP '+res.status+'）');
  }
  const chunks=[];let bytes=0;
  for await(const chunk of res.body) {
    bytes+=chunk.length;if(bytes>limit)throw new Error('下载超过签名文件的大小');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,bytes);
}
export function desktopCli() {
  if (process.env.REPLICA_DSH_CLI) return [process.env.REPLICA_DSH_CLI,[]];
  const resources=new Set([process.resourcesPath,join(dirname(process.execPath),'resources'),
    resolve(dirname(process.execPath),'../Resources')].filter(Boolean));
  for (const entry of [process.execPath,process.argv[1]].filter(Boolean)) {
    for (let dir=dirname(resolve(entry));dir!==dirname(dir);dir=dirname(dir)) {
      if (basename(dir).toLowerCase()==='resources') { resources.add(dir); break; }
    }
  }
  if (process.platform==='win32') {
    const local=process.env.LOCALAPPDATA;
    for (const base of [local && join(local,'Programs'),process.env.ProgramFiles,process.env['ProgramFiles(x86)']].filter(Boolean))
      for (const app of ['DeepSeek Harness','DeepSeekRuntime','@deepseek-aidsh-desktop']) resources.add(join(base,app,'resources'));
  }
  for (const root of resources) for(const app of ['app','app.asar.unpacked','app.asar']) {
    const file=join(root,app,'dsh','node_modules','@deepseek-ai','dsh-desktop-host','lib','cli.js');
    if (process.platform==='win32' && (app==='app.asar' ? existsSync(join(root,app)) : existsSync(file))) {
      const binary=['DeepSeek Harness.exe','DeepSeekRuntime.exe'].map(exe=>join(dirname(root),exe)).find(existsSync);
      if (binary) return [binary,['--expose-internals',file]];
    }
    if (existsSync(file)) return [process.execPath,['--expose-internals',file]];
  }
  const mac='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
  if (process.platform==='darwin' && existsSync(mac)) return [mac,[]];
  throw new Error('找不到此桌面安装的 DSH 运行时');
}
async function nativeInstall(spec,home) {
  const [binary,args]=desktopCli();
  try {
    await exec(binary,[...args,'plugin','--profile','desktop','add',spec],{
      cwd:home,env:{...process.env,ELECTRON_RUN_AS_NODE:'1',DSH_HOME:home,CI:'true'},
      windowsHide:true,timeout:180000,maxBuffer:2*1024*1024});
  } catch(e) { throw new Error('宿主安装失败：'+(e.code || e.signal || 'unknown')); }
}

// The manager owns the profile lock and the HMR transaction for both installation and rollback.
export async function installManagedBundle(manager, spec) {
  const result = await manager.installBundle(spec);
  if (result?.application === 'applied' || result?.application === 'restart-required') return result;
  const detail = result?.error?.diagnostic || result?.error?.code || result?.application || '宿主未返回结果';
  throw new Error('宿主安装失败：'+detail);
}

async function archiveInstalledPackage(active, directory, archive) {
  const staging=await mkdtemp(join(directory,'backup-'));
  try {
    const bundle=join(staging,'package');
    await mkdir(bundle);
    const manifest=JSON.parse(await readFile(join(active,'package.json'),'utf8'));
    // Only shipped code is backed up. The installer must resolve dependencies from its store
    // even when the original release included them in its tarball.
    delete manifest.bundledDependencies;
    delete manifest.bundleDependencies;
    await writeFile(join(bundle,'package.json'),JSON.stringify(manifest));
    for (const entry of ['lib','public','scripts','cordis.patch.yml'])
      await cp(join(active,entry),join(bundle,entry),{recursive:true});
    await exec('tar',['-czf',archive,'-C',staging,'package'],{windowsHide:true,timeout:60000,env:{...process.env,COPYFILE_DISABLE:'1'}});
  } finally { await rm(staging,{recursive:true,force:true}); }
}

export function desktopUpdater({root,home,version,check,busy,activate,read=downloadFile,key=trust,install=nativeInstall,source=checkout}) {
  const directory=join(root,'updates'), record=join(directory,'status.json'), lock=join(directory,'install.lock');
  const profile=join(home,'profiles','desktop'), installed=join(profile,'node_modules',name);
  const state=()=>readStoredJson(record) || {phase:'idle',log:[]};
  let running;
  function mark(phase,message,fields={}) {
    const last=state();
    saveStoredJson(record,{...last,...fields,phase,message,log:[...(last.log || []).slice(-18),message]});
  }
  const installedVersion=async()=>JSON.parse(await readFile(join(installed,'package.json'),'utf8')).version;
  function installerAlive() {
    const pid=readStoredJson(lock)?.owner;
    if (!Number.isSafeInteger(pid) || pid<=0) return false;
    try { process.kill(pid,0); return true; } catch (e) { return e.code==='EPERM'; }
  }
  function status() {
    const info=state();
    const active = ['downloading','verifying','installing','activating'].includes(info.phase);
    if (active && (running || installerAlive())) return info;
    const changedVersion = info.previous && info.previous !== version;
    if (!info.target || (!active && info.phase !== 'restart' && !changedVersion)) return info;

    // Harness's own “Add plugin” can replace the package without writing our journal.
    const disk = readStoredJson(join(installed,'package.json'))?.version;
    if (disk === version) {
      if (info.target === version) return {...info, phase:'done', problem:'', message:'当前已加载 v'+version};
      if (info.phase === 'restart' || changedVersion) return {phase:'idle', log:info.log || []};
    }
    if (disk && disk !== version && (info.phase === 'restart' || (active && disk === info.target)))
      return {...info, phase:'restart', target:disk, message:'已安装 v'+disk+'，重新打开 DeepSeek Harness 后生效'};
    if (active) return {...info, phase:'failed', message:'上次更新中断，可重新安装'};
    return info;
  }
  async function perform(target, metadata, port) {
    const origin=download+target+'/';
    let previous, restoreSource, configured, changed=false;
    try {
      if (await busy()) throw new Error('有会话正在运行，请等回复结束后再更新');
      mark('downloading','从自有 GitHub 下载 v'+target,{target,previous:version,problem:''});
      const sig=JSON.parse(await read(origin+'release-signature.json',8192));
      const info=verifyUpdate(sig,target,key);
      const bytes=await read(origin+name+'-'+target+'.tgz',info.size);
      if (bytes.length!==info.size || createHash('sha256').update(bytes).digest('hex')!==info.sha256)
        throw new Error('更新包摘要不匹配');
      const archive=join(directory,name+'-'+target+'-'+info.sha256.slice(0,12)+'.tgz');
      const temp=archive+'.'+randomUUID();await writeFile(temp,bytes,{mode:0o600});await rename(temp,archive);
      mark('verifying','已验证发行签名和 SHA-256');
      const active=await realpath(installed);
      if (active!==await realpath(source) || await installedVersion()!==version) throw new Error('插件安装已变更，请重新打开桌面端');
      configured=JSON.parse(await readFile(join(profile,'package.json'),'utf8')).dependencies?.[name];
      if (!configured || !metadata.available) throw new Error('当前桌面配置未登记此插件');
      if (/^(file|link):/.test(configured)) {
        const path=resolve(profile,configured.replace(/^(file|link):/,''));
        if (path.startsWith(directory+sep) && path.endsWith('.tgz') && existsSync(path)) restoreSource=path;
      }
      // An already registered directory is refused by Harness's live installer. Restore
      // linked installs from a versioned package too, without reinstalling into the checkout.
      previous=join(directory,'restore-'+version+'-'+randomUUID()+'.tgz');
      await archiveInstalledPackage(active,directory,previous);
      if (await busy()) throw new Error('等待更新期间有会话开始运行，请在回复结束后重试');
      const locator=join(profile,'.dsh-mobile-replica-root.json');
      saveStoredJson(locator,{root,host:true});
      mark('installing','已保留 v'+version+'，正在通过桌面插件管理器安装',{backup:basename(previous)});
      changed=true;
      const installation=await install(archive,home);
      if (await installedVersion()!==target) throw new Error('宿主读回的安装版本不符');
      mark('activating','已安装 v'+target+'，正在核对网关');
      const applied=await activate(target,port,installation);
      mark(applied?'done':'restart',applied?'新版网关已通过健康检查':'安装已完成，重新打开 DeepSeek Harness 后生效');
    } catch(e) {
      let phase='failed', problem=e.message;
      const sameInstall = changed && readStoredJson(join(installed,'package.json'))?.version===version &&
        readStoredJson(join(profile,'package.json'))?.dependencies?.[name]===configured;
      if (changed && previous && !sameInstall) {
        try {
          const recovery=await install(restoreSource || previous,home);
          if (await installedVersion()!==version) throw new Error('版本校验失败');
          const active=await activate(version,port,recovery);
          phase='rolled-back';problem+='，已恢复 v'+version+(active?'':'，请重新打开 DeepSeek Harness');
        } catch (restore) { problem+='；恢复未完成：'+restore.message; }
      }
      mark(phase,problem,{target,previous:version,problem});
    }
  }
  async function start(target,port) {
    if (!stable.test(target || '')) throw new HttpError(400,'更新版本无效');
    if (running) return status();
    const latest=await check();
    if (latest.unavailable) throw new HttpError(503,'无法核对 GitHub 稳定版，请在手机网关重新检查更新');
    if (!latest.available || latest.latest!==target) throw new HttpError(409,'请刷新后选择自己的最新稳定版');
    await mkdir(directory,{recursive:true,mode:0o700});
    const owner=process.pid;
    try { saveStoredJson(lock,{owner},true); }
    catch(e) {
      if(e.code!=='EEXIST') throw e;
      if (installerAlive()) throw new HttpError(409,'已有更新正在执行');
      await rm(lock,{force:true});return start(target,port);
    }
    running=perform(target,latest,port).finally(async()=>{await rm(lock,{force:true});running=null;});
    return {phase:'starting',target,log:['正在检查桌面状态']};
  }
  return {start,status,settled:()=>running};
}
