import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {desktopUpdater} from '../lib/plugin-update.js';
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
  let invalid=false,tamper=false,busy=false,fail=false,offline=false,installs=[];
  const updater=desktopUpdater({root,home,version,source,key,check:async()=>({latest:target,available:true,unavailable:offline}),busy:async()=>busy,
    activate:async v=>{if(fail && v===target)throw Error('gateway did not start');return true;},
    read:async url=>url.endsWith('.json')?JSON.stringify({manifest:manifest.toString('base64'),signature:invalid?'x':signature}):tamper?Buffer.from('modified'):bytes,
    install:async archive=>{installs.push(archive);await pkg(archive.includes('restore-')?version:target);}});
  async function run(){await updater.start(target,1234);await updater.settled();return updater.status();}
  offline=true;await assert.rejects(updater.start(target),{status:503});offline=false;
  assert.equal(updater.status().phase,'idle');
  invalid=true;assert.match((await run()).problem,/签名/);invalid=false;
  tamper=true;assert.match((await run()).problem,/摘要/);tamper=false;
  busy=true;const blocked=await run();assert.match(blocked.problem,/会话/);assert.equal(blocked.target,target);busy=false;assert.equal(installs.length,0);
  fail=true;assert.equal((await run()).phase,'rolled-back');assert.equal(installs.length,2);fail=false;
  assert.equal((await run()).phase,'done');
  assert.equal(JSON.parse(await readFile(join(profile,'.dsh-mobile-replica-root.json'))).root,root);
  assert.equal(JSON.parse(await readFile(join(source,'package.json'))).version,target);
  await assert.rejects(updater.start('1.1.1'),/最新稳定版/);
});
