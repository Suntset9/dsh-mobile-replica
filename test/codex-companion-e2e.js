// Exercise the installed CLI with an empty home and no separately installed Codex Mobile.
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const {startCodexCompanion}=await import(process.env.REPLICA_TEST_PACKAGE
  ? pathToFileURL(join(process.env.REPLICA_TEST_PACKAGE,'lib','codex-companion.js')).href
  : '../lib/codex-companion.js');
import {MobileClient} from '../public/client.js';

const home=await mkdtemp(join(tmpdir(),'companion-e2e-'));
const root=join(home,'.dsh-mobile-codex');
const env={...process.env,HOME:home,USERPROFILE:home,DSH_HOME:join(home,'.dsh'),REPLICA_DATA:'',DSH_CODEX_MOBILE_DATA:root};
delete env.CODEX_HOME;
const settings={userHome:home,env,adminPreference:()=>null};
let service;
async function wait(check,label) {
  for(let i=0;i<220;i++) { const value=await check();if(value)return value; await delay(150); }
  throw Error(label+' '+JSON.stringify(await service.status()));
}
try {
  await mkdir(join(home,'.codex'));
  service=startCodexCompanion(settings);
  const online=await wait(async()=>(await service.status()).online,'first start');
  const cfg=JSON.parse(await readFile(join(root,'gateway.json'),'utf8'));
  assert.equal(cfg.codexHome,join(home,'.codex')); assert.equal(cfg.network,false);
  assert.equal(JSON.parse(await readFile(join(root,'state','preferences.json'),'utf8')).githubAdminChat,null);
  const base='http://127.0.0.1:'+online.port;
  const phone=new MobileClient(base);
  const ticket=await fetch(base+'/m/panel/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.json());
  await phone.pair(ticket.code);
  const chat=await phone.newSession(cfg.workspaces[0],crypto.randomUUID());
  const before=await fetch(base+'/m/panel/status').then(r=>r.json());
  await service.control('stop');
  await wait(async()=>!(await service.status()).online,'last lease stops');
  service(); service=startCodexCompanion(settings); assert.equal((await service.status()).phase,'stopped');
  await service.control('start'); await wait(async()=>(await service.status()).online,'manual restart');
  const after=await fetch(base+'/m/panel/status').then(r=>r.json());
  assert.equal(after.hostId,before.hostId);assert.deepEqual(after.devices,before.devices);
  assert.ok(Array.isArray((await phone.messages(chat.id)).messages));
  console.log('First install via Harness, native Codex plugin registration, verified running service, persisted stop, and restart with original paired client and session passed.');
} finally {
  if(service){await service.control('stop'); await wait(async()=>!(await service.status()).online,'fixture shutdown').finally(service);}
  await rm(home,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
