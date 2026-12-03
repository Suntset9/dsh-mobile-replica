import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {cachedDesktopRelease,desktopUpdater,installManagedBundle} from '../lib/plugin-update.js';
import {releaseChecker} from '../lib/github-release.js';
import {computerPushRegistration,removeComputerPush} from '../public/push-registration.js';

test('each paired computer keeps its own push key and the original iPhone subscription survives switching and removal',async()=>{
  const home='A'.repeat(43),win='B'.repeat(43),third='C'.repeat(43);
  const registered=new Map(), removed=[], created=[];
  const reg=(scope,key)=>({scope:'https://phone.test'+scope,active:true,
    pushManager:{getSubscription:async()=>({key,unsubscribe:async()=>removed.push(key)})},
    unregister:async()=>registered.delete(scope)});
  const main=reg('/m/','old');
  const workers={getRegistration:async path=>registered.get(path)||main,register:async (_,opts)=>{
    created.push(opts.scope);
    const entry=reg(opts.scope,opts.scope.includes(win)?'win':'third');registered.set(opts.scope,entry);return entry;
  }};
  const matches=(sub,key)=>sub.key===key;
  assert.equal(await computerPushRegistration(workers,home,'old',matches,true),main);
  assert.equal(await computerPushRegistration(workers,win,'win',matches,false),null);
  const w=await computerPushRegistration(workers,win,'win',matches,true);
  assert.notEqual(w,main);
  assert.equal(await computerPushRegistration(workers,win,'win',matches,true),w);
  assert.notEqual(await computerPushRegistration(workers,third,'third',matches,true),w);
  assert.deepEqual(created,['/m/push-host/'+win+'/','/m/push-host/'+third+'/']);
  await removeComputerPush(workers,win);
  assert.deepEqual(removed,['win']);assert.equal(registered.size,1);
  assert.equal(await computerPushRegistration(workers,home,'old',matches,false),main);
});

test('desktop updater verifies owner signature and bytes, rolls back failed activation, rejects busy sessions and preserves profile',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'replica-signed-update-'));t.after(()=>rm(tmp,{recursive:true,force:true}));
  const home=join(tmp,'host'),root=join(tmp,'state'),profile=join(home,'profiles','desktop'),name='dsh-mobile-replica',
    source=join(profile,'node_modules',name), version='0.23.9',target='0.24.0';
  for(const dir of ['lib','public','scripts'])await mkdir(join(source,dir),{recursive:true});
  await mkdir(root);
  await writeFile(join(source,'cordis.patch.yml'),'{}');
  const pkg=v=>writeFile(join(source,'package.json'),JSON.stringify({name,version:v}));
  await pkg(version);
  await writeFile(join(profile,'package.json'),JSON.stringify({dependencies:{[name]:'github:Suntset9/'+name}}));
  const {publicKey:key,privateKey}=generateKeyPairSync('ed25519'),bytes=Buffer.from('verified installer payload');
  const manifest=Buffer.from(JSON.stringify({name,version:target,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}));
  const signature=sign(null,manifest,privateKey).toString('base64');
  let invalid=false,tamper=false,busy=false,fail=false,offline=false,refuse=false,restart=false,installs=[];
  const updater=desktopUpdater({root,home,version,source,key,check:async()=>({latest:target,available:true,unavailable:offline}),busy:async()=>busy,
    activate:async (v,port,installation)=>{if(fail && v===target)throw Error('gateway did not start');return installation?.application!=='restart-required';},
    read:async url=>url.endsWith('.json')?JSON.stringify({manifest:manifest.toString('base64'),signature:invalid?'x':signature}):tamper?Buffer.from('modified'):bytes,
    install:async archive=>{installs.push(archive);if(refuse)throw Error('install refused');await pkg(archive.includes('restore-')?version:target);
      return {application:restart?'restart-required':'applied'};}});
  async function run(){await updater.start(target,1234);await updater.settled();return updater.status();}
  offline=true;await assert.rejects(updater.start(target),{status:503});offline=false;
  assert.equal(updater.status().phase,'idle');
  invalid=true;assert.match((await run()).problem,/签名/);invalid=false;
  tamper=true;assert.match((await run()).problem,/摘要/);tamper=false;
  busy=true;const blocked=await run();assert.match(blocked.problem,/会话/);assert.equal(blocked.target,target);busy=false;assert.equal(installs.length,0);
  fail=true;assert.equal((await run()).phase,'rolled-back');assert.equal(installs.length,2);fail=false;
  refuse=true;assert.equal((await run()).phase,'failed');assert.equal(installs.length,3);refuse=false;
  const manual=desktopUpdater({root,home,version:target,source});
  assert.equal(manual.status().phase,'failed');
  await pkg(target);
  assert.equal(manual.status().phase,'done');assert.ok(manual.status().log.some(line=>line.includes('refused')));
  await pkg('0.24.2');
  assert.equal(desktopUpdater({root,home,version:'0.24.2',source}).status().phase,'idle');
  await pkg(version);
  restart=true;assert.equal((await run()).phase,'restart');assert.equal(manual.status().phase,'done');
  await pkg(version);restart=false;
  assert.equal((await run()).phase,'done');
  assert.equal(JSON.parse(await readFile(join(profile,'.dsh-mobile-replica-root.json'))).root,root);
  assert.equal(JSON.parse(await readFile(join(source,'package.json'))).version,target);
  await assert.rejects(updater.start('1.1.1'),/最新稳定版/);
});

test('a manual upgrade supersedes an earlier restart prompt and preserves its history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'replica-update-history-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const home = join(root, 'home');
  const installed = join(home, 'profiles', 'desktop', 'node_modules', 'dsh-mobile-replica');
  const updates = join(root, 'updates');
  await mkdir(installed, {recursive:true});
  await mkdir(updates);
  const record = join(updates, 'status.json');
  const history = ['已安装 v0.24.3，正在核对网关', '安装已完成，重新打开 DeepSeek Harness 后生效'];
  const pending = {phase:'restart', previous:'0.24.2', target:'0.24.3', log:history};
  const diskVersion = version => writeFile(join(installed,'package.json'), JSON.stringify({version}));
  const status = version => desktopUpdater({home, root, version}).status();
  await writeFile(record, JSON.stringify(pending));
  await diskVersion('0.24.3');
  assert.equal(status('0.24.2').phase, 'restart');
  assert.equal(status('0.24.3').phase, 'done');
  await diskVersion('0.24.4');
  assert.equal(status('0.24.4').phase, 'idle');
  assert.deepEqual(status('0.24.4').log, history);
  assert.deepEqual(JSON.parse(await readFile(record)), pending);
  await diskVersion('0.24.2');
  assert.equal(status('0.24.2').phase, 'idle');
});

test('a cold desktop discovers only a complete signed cache and revalidates it before invoking Harness', async t => {
  const root=await mkdtemp(join(tmpdir(),'replica-offline-upgrade-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const name='dsh-mobile-replica',old='0.24.8',target='0.24.11',profile=join(root,'profiles','desktop');
  const source=join(profile,'node_modules',name),updates=join(root,'updates');
  for (const dir of ['lib','public','scripts']) await mkdir(join(source,dir),{recursive:true});
  await writeFile(join(source,'cordis.patch.yml'),'{}');
  const setVersion=v=>writeFile(join(source,'package.json'),JSON.stringify({name,version:v}));
  await setVersion(old);
  await writeFile(join(profile,'package.json'),JSON.stringify({dependencies:{[name]:'github:Suntset9/'+name}}));
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const bytes=Buffer.from('v0.24.11 release'),sha256=createHash('sha256').update(bytes).digest('hex');
  const manifest=Buffer.from(JSON.stringify({name,version:target,size:bytes.length,sha256}));
  const signature=JSON.stringify({manifest:manifest.toString('base64'),signature:sign(null,manifest,privateKey).toString('base64')});
  const sigFile=join(updates,'signature-'+target+'.json'),archive=join(updates,name+'-'+target+'-'+sha256.slice(0,12)+'.tgz');
  const calls=[], installs=[];
  let offline=false, unavailable='release-signature.json', accept=false;
  function boot(busy=async()=>false) {
    const check=releaseChecker(()=>old,async()=>offline ? new Response(null,{status:503}) : Response.json({tag_name:'v'+target}),
      Date.now,(current,preferred)=>cachedDesktopRelease(root,current,preferred,publicKey));
    const updater=desktopUpdater({root,home:root,version:old,source,key:publicKey,check,busy,
      read:async url=>{
        const file=new URL(url).pathname.split('/').at(-1);calls.push(file);
        if (offline || file===unavailable) throw new TypeError('fetch failed',{cause:Object.assign(Error('reset'),{code:'ECONNRESET'})});
        return file.endsWith('.json') ? signature : bytes;
      },
      install:async path=>{installs.push(path);if(!accept)throw Error('宿主忙');await setVersion(target);},
      activate:async()=>true});
    return {check,updater};
  }
  async function run(updater) {
    await updater.start(target);await updater.settled();return updater.status();
  }
  const bundle=name+'-'+target+'.tgz';
  assert.match((await run(boot().updater)).problem,/下载发行签名失败.*ECONNRESET/);
  assert.deepEqual(calls.splice(0),['release-signature.json']);
  unavailable=bundle;
  assert.match((await run(boot().updater)).problem,/下载安装包失败.*ECONNRESET/);
  assert.deepEqual(calls.splice(0),['release-signature.json',bundle]);
  assert.deepEqual(JSON.parse(await readFile(sigFile)),JSON.parse(signature));
  offline=true;
  assert.equal((await boot().check()).offlineReady,undefined);
  await assert.rejects(boot().updater.start(target),{status:503});
  assert.deepEqual(installs,[]);
  offline=false;unavailable=null;
  assert.equal((await run(boot().updater)).phase,'failed');
  assert.deepEqual(calls.splice(0),[bundle]); // Earlier request already persisted the verified manifest.
  assert.deepEqual(installs,[archive]);
  await rm(sigFile); // Older installers kept the archive without its signature.
  assert.equal((await run(boot().updater)).phase,'failed');
  assert.deepEqual(calls.splice(0),['release-signature.json']);
  offline=true;
  const {check,updater}=boot();
  const release=await check();
  assert.equal(release.latest,target);assert.equal(release.offlineReady,true);
  await writeFile(archive,Buffer.alloc(bytes.length)); // Replace it after the UI displayed the install button.
  await assert.rejects(updater.start(target),{status:503});
  await writeFile(archive,bytes);
  await writeFile(sigFile,JSON.stringify({...JSON.parse(signature),signature:'invalid'}));
  await assert.rejects(updater.start(target),{status:503});
  await writeFile(join(updates,'signature-0.24.12.json'),signature);
  assert.equal((await boot().check()).offlineReady,undefined);
  await writeFile(sigFile,signature);
  assert.equal(await cachedDesktopRelease(root,old,'0.24.12',publicKey),null);
  await assert.rejects(updater.start(old),{status:409});
  await assert.rejects(updater.start('0.24.7'),{status:409});
  let checks=0;
  const swapped=boot(async()=>{
    if (++checks===2) await writeFile(archive,Buffer.alloc(bytes.length));
    return false;
  });
  assert.match((await run(swapped.updater)).problem,/安装包在准备期间已更改/);
  assert.equal(installs.length,2);
  await writeFile(archive,bytes);
  accept=true;
  assert.equal((await run(updater)).phase,'done');assert.deepEqual(calls,[]);
  assert.deepEqual(installs,[archive,archive,archive]);
  assert.equal(JSON.parse(await readFile(join(source,'package.json'))).version,target);
});

test('the desktop delegates activation to the public Harness install transaction',async()=>{
  const spec='/release/dsh-mobile-replica.tgz';
  let outcome;
  const manager={installBundle:async input=>{assert.equal(input,spec);return outcome;}};
  for(const application of ['applied','restart-required']){
    outcome={application};assert.equal(await installManagedBundle(manager,spec),outcome);
  }
  outcome={application:'failed',error:{code:'operation-error',diagnostic:'details from Harness'}};
  await assert.rejects(installManagedBundle(manager,spec),/details from Harness/);
  outcome={application:'cancelled'};await assert.rejects(installManagedBundle(manager,spec),/cancelled/);
});
