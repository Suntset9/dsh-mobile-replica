// The desktop installs only an owner-signed asset from the stable release of this repository.
import {createHash,createPublicKey,verify,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,readFileSync} from 'node:fs';
import {cp,mkdir,mkdtemp,open,readdir,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {HttpError,readStoredJson,saveStoredJson} from './store.js';
import {compareVersions,stableVersion} from './github-release.js';
import {downloadFile,downloadProblem} from './release-download.js';
export {downloadFile};

const exec = promisify(execFile);
const name = 'dsh-mobile-replica';
const download = 'https://github.com/Suntset9/'+name+'/releases/download/v';
const trust = createPublicKey(readFileSync(new URL('./release-public.pem',import.meta.url)));
const checkout = fileURLToPath(new URL('..',import.meta.url));
const cap = 48*1024*1024;
const signatureLimit = 8192;
export function verifyUpdate(record,version,key=trust,expectedName=name) {
  const manifest=Buffer.from(record.manifest,'base64');
  if (!verify(null,manifest,key,Buffer.from(record.signature,'base64'))) throw new Error('更新包签名不匹配');
  const info=JSON.parse(manifest);
  if (info.name!==expectedName || !stableVersion.test(version) || info.version!==version || !/^[a-f0-9]{64}$/.test(info.sha256) ||
      !Number.isSafeInteger(info.size) || info.size<1 || info.size>cap) throw new Error('签名清单与目标版本不符');
  return info;
}
async function cachedBytes(path, limit) {
  let file;
  try {
    file = await open(path,'r');
    const stat = await file.stat();
    if (stat.isFile() && stat.size > 0 && stat.size <= limit) return await file.readFile();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally { await file?.close(); }
  return null;
}

async function cachedManifest(directory, target, key) {
  const bytes = await cachedBytes(join(directory,'signature-'+target+'.json'),signatureLimit);
  if (!bytes) return null;
  try { return verifyUpdate(JSON.parse(bytes),target,key); }
  catch { return null; } // A partial or untrusted cache can be repaired from the release.
}

function archivePath(directory, info) {
  return join(directory,name+'-'+info.version+'-'+info.sha256.slice(0,12)+'.tgz');
}
function matchesPackage(bytes, info) {
  return bytes?.length === info.size && createHash('sha256').update(bytes).digest('hex') === info.sha256;
}

export async function cachedDesktopRelease(root, installed, preferred, key=trust) {
  if (!stableVersion.test(installed)) return null;
  const directory = join(root,'updates');
  let candidates;
  if (preferred) candidates = [preferred];
  else {
    let names;
    try { names = await readdir(directory); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    candidates = names.filter(file => file.startsWith('signature-') && file.endsWith('.json'))
      .map(file => file.slice('signature-'.length,-5)).filter(version => stableVersion.test(version))
      .sort((a,b) => compareVersions(b,a));
  }
  for (const version of candidates) {
    if (!stableVersion.test(version) || compareVersions(version,installed) <= 0) continue;
    const info = await cachedManifest(directory,version,key);
    if (info && matchesPackage(await cachedBytes(archivePath(directory,info),info.size),info)) return version;
  }
  return null;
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
  async function prepareArchive(target, offline) {
    const origin=download+target+'/';
    async function asset(filename, limit, label) {
      if (offline) throw new Error('本机缺少已验证的'+label+'，请联网重试');
      try { return await read(origin+filename,limit); }
      catch (error) { throw new Error('下载'+label+'失败：'+downloadProblem(error),{cause:error}); }
    }
    let info=await cachedManifest(directory,target,key);
    if (!info) {
      const record=JSON.parse(await asset('release-signature.json',signatureLimit,'发行签名'));
      info=verifyUpdate(record,target,key);
      saveStoredJson(join(directory,'signature-'+target+'.json'),record);
    }
    const archive=archivePath(directory,info);
    if (matchesPackage(await cachedBytes(archive,info.size),info)) {
      mark('verifying','使用本地已校验的安装包 v'+target);
    } else {
      const bytes=await asset(name+'-'+target+'.tgz',info.size,'安装包');
      if (!matchesPackage(bytes,info)) throw new Error('更新包摘要不匹配');
      const temp=archive+'.'+randomUUID()+'.tmp';
      try {
        await writeFile(temp,bytes,{flag:'wx',mode:0o600});
        await rename(temp,archive);
      } finally { await rm(temp,{force:true}); }
    }
    return {archive,info};
  }
  async function perform(target, offline, port) {
    let previous, restoreSource, configured, changed=false;
    try {
      if (await busy()) throw new Error('有会话正在运行，请等回复结束后再更新');
      mark('downloading','正在准备安装 v'+target,{target,previous:version,problem:''});
      const {archive,info}=await prepareArchive(target,offline);
      mark('verifying','已验证发行签名和 SHA-256');
      const active=await realpath(installed);
      if (active!==await realpath(source) || await installedVersion()!==version) throw new Error('插件安装已变更，请重新打开桌面端');
      configured=JSON.parse(await readFile(join(profile,'package.json'),'utf8')).dependencies?.[name];
      if (!configured) throw new Error('当前桌面配置未登记此插件');
      if (/^(file|link):/.test(configured)) {
        const path=resolve(profile,configured.replace(/^(file|link):/,''));
        if (path.startsWith(directory+sep) && path.endsWith('.tgz') && existsSync(path)) restoreSource=path;
      }
      // An already registered directory is refused by Harness's live installer. Restore
      // linked installs from a versioned package too, without reinstalling into the checkout.
      previous=join(directory,'restore-'+version+'-'+randomUUID()+'.tgz');
      await archiveInstalledPackage(active,directory,previous);
      if (await busy()) throw new Error('等待更新期间有会话开始运行，请在回复结束后重试');
      if (!matchesPackage(await cachedBytes(archive,info.size),info)) throw new Error('安装包在准备期间已更改，请重新安装');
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
    if (typeof target!=='string' || !stableVersion.test(target)) throw new HttpError(400,'更新版本无效');
    if (running) return status();
    if (!stableVersion.test(version) || compareVersions(target,version)<=0) throw new HttpError(409,'请选择高于当前版本的稳定版');
    const latest=await check();
    if (latest.unavailable) {
      if ((latest.latest && latest.latest!==target) || !await cachedDesktopRelease(root,version,target,key))
        throw new HttpError(503,'GitHub 暂时不可用，本机缺少此版本的完整签名安装包');
    } else if (!latest.available || latest.latest!==target) throw new HttpError(409,'请刷新后选择自己的最新稳定版');
    await mkdir(directory,{recursive:true,mode:0o700});
    const owner=process.pid;
    try { saveStoredJson(lock,{owner},true); }
    catch(e) {
      if(e.code!=='EEXIST') throw e;
      if (installerAlive()) throw new HttpError(409,'已有更新正在执行');
      await rm(lock,{force:true});return start(target,port);
    }
    running=perform(target,!!latest.unavailable,port).finally(async()=>{await rm(lock,{force:true});running=null;});
    return {phase:'starting',target,log:['正在检查桌面状态']};
  }
  return {start,status,settled:()=>running};
}
