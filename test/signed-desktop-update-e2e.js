// Exercise the actual Harness installer and the release signature in an isolated desktop profile.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {copyFile,mkdtemp,mkdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {cachedDesktopRelease,desktopCli,desktopUpdater,verifyUpdate} from '../lib/plugin-update.js';
import {releaseChecker} from '../lib/github-release.js';
const [assets,old,version,offlineFrom]=process.argv.slice(2);
if (!assets || !old || !version) throw Error('用法：node test/signed-desktop-update-e2e.js 发行目录 旧版本 目标版本 [离线测试用旧版.tgz]');
const root=await realpath(await mkdtemp(join(tmpdir(),'signed-desktop-upgrade-')));
const name='dsh-mobile-replica',home=join(root,'dsh'),profile=join(home,'profiles','desktop'),
  state=join(root,'data'),installed=join(profile,'node_modules',name),bundles=['@deepseek-ai/dsh-base',name];
const [cli,args]=desktopCli();
const load=(dir,file)=>import(pathToFileURL(join(dir,file)));
const pkg=async()=>JSON.parse(await readFile(join(installed,'package.json')));
try {
  await mkdir(profile,{recursive:true});await mkdir(state);
  await writeFile(join(profile,'package.json'),JSON.stringify({name:'replica-upgrade-fixture',private:true,dsh:{profile:{bundles}}}));
  if (offlineFrom) {
    process.env.npm_config_offline='true';
    process.env.npm_config_registry='http://127.0.0.1:1/';
  }
  const env={...process.env,DSH_HOME:home,REPLICA_DISCOVERY:'off',REPLICA_DATA:state,CI:'true',GIT_TERMINAL_PROMPT:'0',npm_config_fetch_retries:'1',ELECTRON_RUN_AS_NODE:'1'};
  const original=offlineFrom ? resolve(offlineFrom) : 'git+https://github.com/Suntset9/'+name+'.git#v'+old;
  execFileSync(cli,[...args,'plugin','--profile','desktop','add',original],{env,cwd:root,timeout:120000,stdio:'pipe'});
  assert.equal((await pkg()).version,old);
  const source=await realpath(installed);
  const paths=await load(source,'lib/paths.js'),store=await (await load(source,'lib/store.js')).createStore(paths.stateRoot(paths.dshHome(state)));
  const protocol=await load(source,'public/protocol.js'), phone=await protocol.publicText((await protocol.newIdentity()).publicKey);
  const device=store.enroll(store.invite().split('.')[1],phone,'iPhone fixture');store.addChat('fixture-before-update');
  const installFromOld=existsSync(join(source,'lib/plugin-update.js')) ? (await load(source,'lib/plugin-update.js')).desktopUpdater : desktopUpdater;
  const options={root:state,home,source,version:old,check:async()=>({latest:version,available:true}),busy:async()=>false,
    read:url=>readFile(join(resolve(assets),new URL(url).pathname.split('/').at(-1))),
    activate:async expected=>(await pkg()).version===expected};
  let assetRequests=0;
  if (offlineFrom) {
    const updates=join(state,'updates'), signature=join(resolve(assets),'release-signature.json');
    const info=verifyUpdate(JSON.parse(await readFile(signature)),version);
    await mkdir(updates,{recursive:true});
    await copyFile(signature,join(updates,'signature-'+version+'.json'));
    await copyFile(join(resolve(assets),name+'-'+version+'.tgz'),join(updates,name+'-'+version+'-'+info.sha256.slice(0,12)+'.tgz'));
    options.check=releaseChecker(()=>old,async()=>new Response(null,{status:503}),Date.now,
      (installed,preferred)=>cachedDesktopRelease(state,installed,preferred));
    options.read=async()=>{assetRequests++;throw new Error('unexpected offline asset request');};
    assert.ok((await options.check()).offlineReady);
  }
  const updater=(offlineFrom ? desktopUpdater : installFromOld)(options);
  await updater.start(version);await updater.settled();assert.equal(updater.status().phase,'done',JSON.stringify(updater.status()));
  if (offlineFrom) assert.equal(assetRequests,0);
  assert.equal((await pkg()).version,version);
  const current=await realpath(installed);
  assert.notEqual(source,current);
  const fresh=await (await load(current,'lib/store.js')).createStore(paths.stateRoot(paths.dshHome(state)));
  assert.equal(fresh.hostId,store.hostId);assert.equal(fresh.device(device).publicKey,phone);assert.equal(fresh.chat('fixture-before-update').id,'fixture-before-update');
  assert.deepEqual(JSON.parse(await readFile(join(profile,'package.json'))).dsh.profile.bundles,bundles);
  const checkRoot="import {join} from 'node:path';import {pathToFileURL} from 'node:url';const p=await import(pathToFileURL(join(process.argv[1],'lib/paths.js')));if(p.dataRoot()!==process.argv[2])throw Error('wrong root');await import(pathToFileURL(join(process.argv[1],'lib/windows-lan.js')));";
  delete env.REPLICA_DATA;
  execFileSync(process.execPath,['--input-type=module','-e',checkRoot,current,state],{cwd:root,env,timeout:15000});
  console.log('PASS '+(offlineFrom?'offline signed cache (0 asset requests)':'signed GitHub installation')+' v'+old+' → v'+version+' with native Harness CLI; same host, pairing, conversation, enabled bundles and data location');
} finally {await rm(root,{recursive:true,force:true});}
