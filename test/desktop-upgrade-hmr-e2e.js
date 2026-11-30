// Test real Harness package transactions and the already-paired client in disposable profiles.
// Build and sign the current release first. The first case starts from the published GitHub tag.
import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {desktopCli,verifyUpdate} from '../lib/plugin-update.js';
import {MobileClient} from '../public/client.js';
import {localModel} from './local-model.js';

const exec=promisify(execFile);
const repo=fileURLToPath(new URL('..',import.meta.url));
const assets=resolve(process.argv[2] || join(repo,'.local','releases'));
const {name,version}=JSON.parse(await readFile(join(repo,'package.json')));
const archive=name+'-'+version+'.tgz';
const prefix='https://github.com/Suntset9/'+name;
const signature=JSON.parse(await readFile(join(assets,'release-signature.json')));
verifyUpdate(signature,version);
const [binary,cliArgs]=desktopCli();
const playwright=await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const published=process.argv[3]==='published';

async function eventually(check,ms=30000) {
  const deadline=Date.now()+ms;
  let last;
  do {
    try { const value=await check();if(value)return value; } catch(e) {last=e;}
    await delay(180);
  } while(Date.now()<deadline);
  throw last || Error('Timed out: '+String(check).slice(0,160));
}

async function run(nativeRecovery) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'replica-hmr-')));
  const home=join(root,'home'),profile=join(home,'profiles','desktop'),workspace=join(root,'workspace');
  const feed=join(root,'release-feed.json'),patch=join(root,'fixture.patch.yml'),state=join(root,'updates','status.json');
  const env={...process.env,DSH_HOME:home,DSH_PROFILE:'desktop',REPLICA_DATA:root,REPLICA_DISCOVERY:'off',
    REPLICA_TEST_SIGNED_VERSION:version,REPLICA_TEST_RELEASE_FEED:feed,DSH_TELEMETRY_DISABLED:'1',CI:'true',GIT_TERMINAL_PROMPT:'0'};
  const model=await localModel();
  env.DEEPSEEK_API_KEY='fixture-only';env.DEEPSEEK_BASE_URL=model.url;
  let child,closed,base,page,browser,mirror;
  let logs='';
  const json=async path=>{
    const res=await fetch(base+path,{signal:AbortSignal.timeout(2500)});
    assert.equal(res.status,200,path);return res.json();
  };
  async function issueTicket(){
    const res=await fetch(base+'/m/panel/pair',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    assert.equal(res.status,200);return (await res.json()).code;
  }
  async function boot(){
    logs='';
    child=spawn(binary,[...cliArgs,'--profile','hmr-test','--patch',patch,'--no-open','--host','127.0.0.1','--port','0'],{cwd:workspace,env,stdio:['ignore','pipe','pipe']});
    closed=once(child,'exit');
    for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{logs=(logs+chunk).slice(-30000);});
    const entry=await eventually(()=>logs.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_%.-]+)/)?.[1]);
    base=new URL(entry).origin;
    await eventually(()=>json('/api/m/v1/health'));
    return entry;
  }
  async function stop(){
    if(child && child.exitCode===null && child.signalCode===null){child.kill('SIGTERM');await closed;}
    child=null;
  }
  try {
    for(const dir of [profile,workspace,join(root,'release'),join(home,'storages')])await mkdir(dir,{recursive:true});
    const timestamp=new Date().toISOString();
    await writeFile(join(home,'storages','workspace.json'),JSON.stringify({
      unit:{name:'workspace',version:2},global:{initialized:true,defaultWorkspaceId:'test',workspaceIds:['test']},
      tables:{workspaces:{test:{path:workspace,title:'Workspace',sessionIds:[],createdAt:timestamp,updatedAt:timestamp}}}
    }));
    await symlink(profile,join(home,'profiles','hmr-test'),'junction');
    await writeFile(join(profile,'package.json'),JSON.stringify({name:'hmr-test',private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',name]}}}));
    await writeFile(patch,JSON.stringify([{insert:[{id:'test-release-feed',name:join(repo,'test','release-feed-fixture.js')}]}]));
    for(const file of [archive,'release-signature.json'])await copyFile(join(assets,file),join(root,'release',file));
    await writeFile(feed,JSON.stringify('v'+version));
    const before=nativeRecovery?'0.24.0':'0.0.1';
    let initial='git+'+prefix+'.git#v'+before;
    if(!nativeRecovery){
      // An older version number on the repaired updater, so its ordinary button can install the real signed release.
      const unpack=join(root,'stage');
      await mkdir(unpack);await exec('tar',['-xzf',join(assets,archive),'-C',unpack]);
      const file=join(unpack,'package','package.json'),pkg=JSON.parse(await readFile(file));
      await writeFile(file,JSON.stringify({...pkg,version:before}));
      initial=join(root,'previous.tgz');
      await exec('tar',['-czf',initial,'-C',unpack,'package'],{env:{...env,COPYFILE_DISABLE:'1'}});
    }
    await exec(binary,[...cliArgs,'plugin','--profile','desktop','add',initial],{cwd:root,env,timeout:120000});
    const entry=await boot();
    assert.equal((await json('/api/m/v1/health')).version,before);
    const phone=new MobileClient(base);
    await phone.pair(await issueTicket());
    const requestId=crypto.randomUUID();
    const chat=await eventually(()=>phone.newSession(workspace,requestId),15000);
    await phone.send(chat.id,'升级前的消息',crypto.randomUUID());
    const withReply=async()=>{const result=await phone.messages(chat.id);return !result.busy && result.messages.some(m=>m.text==='本地联调已收到消息。');};
    await eventually(withReply);
    const beforeStatus=await json('/m/panel/status');
    async function clickUpdate(){
      const update=await fetch(base+'/m/panel/update',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({version})});
      assert.equal(update.status,202,await update.text());
      return eventually(async()=>{
        const status=JSON.parse(await readFile(state));
        if(!['done','restart','failed','rolled-back'].includes(status.phase))return false;
        try {await readFile(join(root,'updates','install.lock'));return false;} catch(e){if(e.code!=='ENOENT')throw e;}
        return status;
      },180000);
    }
    if(!nativeRecovery){
      await writeFile(join(root,'reject-next-health-probe'),'once');
      const rollback=await clickUpdate();
      assert.equal(rollback.phase,'rolled-back',rollback.problem);assert.match(rollback.problem,/配对身份/);
      assert.equal(JSON.parse(await readFile(join(profile,'node_modules',name,'package.json'))).version,before);
      await stop();await boot();phone.origin=base;await phone.connect(beforeStatus.hostId,base);await eventually(withReply);
      console.log('Real Harness rollback restored the old version and all original client access');
    }
    const result=await clickUpdate();
    let previousTicket;
    if(nativeRecovery) {
      assert.match(result.problem,/reconciliation must run inside runExclusive/);
      previousTicket=await issueTicket();
      console.log('Reproduced the released 0.24.0 hot-reload error with real Harness');
      let spec=prefix+'/releases/download/v'+version+'/'+archive;
      if(!published){
        const bytes=await readFile(join(assets,archive));
        mirror=createServer((req,res)=>{
          if(req.url!=='/'+archive){res.writeHead(404).end();return;}
          res.writeHead(200,{'content-type':'application/octet-stream','content-length':bytes.length}).end(bytes);
        }).listen(0,'127.0.0.1');
        await once(mirror,'listening');
        spec='http://127.0.0.1:'+mirror.address().port+'/'+archive;
      }
      browser=await playwright.chromium.launch({headless:true,...process.env.REPLICA_BROWSER_PATH?{executablePath:process.env.REPLICA_BROWSER_PATH}:{}});
      page=await browser.newPage({locale:'zh-CN'});
      page.setDefaultTimeout(12000);await page.goto(entry);
      const welcome=page.getByRole('dialog').filter({hasText:'预览版说明'});
      if(await welcome.waitFor({timeout:2200}).then(()=>true,()=>false))await welcome.getByRole('button',{name:'继续',exact:true}).click();
      await page.getByText('插件',{exact:true}).first().click();
      await page.getByRole('button',{name:'添加插件',exact:true}).click();
      await page.getByRole('textbox',{name:'包名或地址'}).fill(spec);
      await page.getByRole('button',{name:'安装',exact:true}).click();
      await eventually(async()=>JSON.parse(await readFile(join(profile,'node_modules',name,'package.json'))).version===version,120000);
      await page.getByText(/已安装，请重启|安装完成|已安装并启用/).first().waitFor({timeout:45000});
    } else {
      assert.ok(['done','restart'].includes(result.phase),result.problem);
      console.log('Signed one-click update through the real gateway and manager:',result.phase);
    }
    await stop();await boot();
    assert.equal((await json('/api/m/v1/health')).version,version);
    const after=await json('/m/panel/status');
    assert.equal(after.hostId,beforeStatus.hostId);assert.deepEqual(after.devices,beforeStatus.devices);
    assert.ok(['done','idle'].includes(after.update.phase),JSON.stringify(after.update));
    if(nativeRecovery)assert.ok(after.update.log.some(line=>line.includes('runExclusive')));
    // Reuse the same client keys. Only the host's ephemeral test listener changed.
    phone.origin=base;await phone.connect(beforeStatus.hostId,base);
    await eventually(withReply,10000);
    if(previousTicket){
      const legacy=new MobileClient(base);await legacy.pair(previousTicket);
      assert.equal((await legacy.call('device/access')).tier,'standard');
    }
    const fresh=new MobileClient(base);await fresh.pair(await issueTicket());
    assert.equal((await fresh.call('device/access')).tier,'full');
    await phone.send(chat.id,'升级后继续同一会话',crypto.randomUUID());
    await eventually(async()=>{
      const {busy,messages}=await phone.messages(chat.id);
      return !busy && messages.some(m=>m.text==='升级后继续同一会话') &&
        messages.filter(m=>m.role==='assistant' && m.text==='本地联调已收到消息。').length===2;
    });
    console.log('PASS',nativeRecovery?'native 添加插件 recovery':'signed gateway update',version,'with the original pairing and conversation');
  } catch(error) {
    if(page)console.error((await page.locator('body').innerText().catch(()=>'' )).slice(-1800));
    console.error(logs.replace(/([?&]token=)[\w%.-]+/g,'$1[redacted]').split('\n').filter(s=>/hmr|error|failed/i.test(s)).slice(-5).join('\n').slice(-1200));
    throw error;
  } finally {
    await browser?.close();await stop();model.server.closeAllConnections();
    await new Promise(done=>model.server.close(done));
    if(mirror)await new Promise(done=>mirror.close(done));
    await rm(root,{recursive:true,force:true});
  }
}
if(process.argv[3]!=='button')await run(true);
if(!published && process.argv[3]!=='recovery')await run(false);
