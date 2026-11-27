import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {readFile, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {withPhoneHost, until} from './phone-host-fixture.js';

const browsers = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
await withPhoneHost(async ({client, store, base, a})=>{
  const {id} = await client.newSession(a), marker='离线保存的第一条正文';
  await client.send(id,marker,crypto.randomUUID());
  await until(async()=>(await client.messages(id)).messages.some(m=>m.role==='assistant'),'本地模型回复');
  let holdStatic = false;
  function relay() {
    return http.createServer((req,res)=>{
      if (holdStatic && req.url.startsWith('/m/')) {
        const timer = setTimeout(() => res.writeHead(503).end(),8000);
        res.once('close',() => clearTimeout(timer)); return;
      }
      const upstream = http.request(new URL(req.url,base),{method:req.method,headers:{...req.headers}},r=>{
        res.writeHead(r.statusCode,r.headers);r.pipe(res);
      });
      upstream.on('error',()=>res.destroy());res.on('close',()=>upstream.destroy());req.pipe(upstream);
    });
  }
  let server=relay();server.listen(0,'127.0.0.1');await once(server,'listening');
  const port=server.address().port, origin='http://127.0.0.1:'+port;
  async function stop(){if(!server.listening)return;const closed=once(server,'close');server.close();server.closeAllConnections();await closed;}
  const browser=await browsers[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.REPLICA_BROWSER_PATH}:{})});
  try {
    const c=await browser.newContext({...browsers.devices['iPhone 13'],defaultBrowserType:undefined});
    const page=await c.newPage(), errors=[];
    page.on('pageerror',e=>errors.push(e.message));await page.goto(origin+'/m/');
    await page.locator('#code').fill(store.invite());await page.locator('#connect').click();
    const line=page.locator('#messages').getByText(marker,{exact:true});
    await line.waitFor();await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
    holdStatic = true;
    await page.reload({waitUntil:'domcontentloaded',timeout:4000});
    await line.waitFor({timeout:3500});
    holdStatic = false;
    await page.locator('#menu').tap();
    const group=page.locator('#drawer .group-toggle').first();await group.tap();
    assert.equal(await group.getAttribute('aria-expanded'),'false');
    await until(async()=>(await client.call('sidebar/folds')).folded.length===1,'另一配对设备能读折叠状态');
    await page.locator('#close').tap();
    await stop();await page.reload({waitUntil:'domcontentloaded'});
    await line.waitFor();await page.locator('#history-hint').waitFor();assert.equal(await line.count(),1);
    await page.locator('#menu').tap();assert.equal(await group.getAttribute('aria-expanded'),'false');await page.locator('#close').tap();
    await page.locator('#text').fill('离线只送一次');await page.locator('#send').tap();
    await page.locator('#outbox').getByText(/离线只送一次/).first().waitFor();
    server=relay();server.listen(port,'127.0.0.1');await once(server,'listening');
    await until(async()=>(await client.messages(id)).messages.some(m=>m.text==='离线只送一次'),'断线补发');
    await page.locator('#history-hint').waitFor({state:'hidden'});assert.equal(await line.count(),1);
    assert.equal((await client.messages(id)).messages.filter(m=>m.text==='离线只送一次').length,1);

    const name='import.txt', content='received file', dest=join(a,name);
    // A real multipart navigation exercises the installed worker before the PWA confirms the import.
    await page.evaluate(({name,content})=>{
      const form=document.createElement('form');form.method='POST';form.enctype='multipart/form-data';form.action='/m/share';
      const file=document.createElement('input');file.type='file';file.name='files';
      const transfer=new DataTransfer();transfer.items.add(new File([content],name,{type:'text/plain'}));file.files=transfer.files;
      const text=document.createElement('input');text.name='text';text.value='请阅读';
      form.append(file,text);document.body.append(form);form.submit();
    },{name,content});
    await page.locator('#import-dialog').waitFor();await assert.rejects(stat(dest),{code:'ENOENT'});
    await page.locator('#import-submit').tap();await page.locator('#import-dialog').waitFor({state:'hidden'});
    assert.equal(await readFile(dest,'utf8'),content);
    assert.equal(await page.locator('#text').inputValue(),'@import.txt\n请阅读');
    const totals=await client.messages(id);assert.ok(!totals.messages.some(m=>m.text?.includes('@import.txt')));
    // A received clipboard file can be cancelled before any write.
    await page.locator('#text').evaluate(el=>{
      const clipboard=new DataTransfer();clipboard.items.add(new File(['cancel'],'cancel.txt',{type:'text/plain'}));
      const event=new Event('paste',{bubbles:true,cancelable:true});Object.defineProperty(event,'clipboardData',{value:clipboard});el.dispatchEvent(event);
    });
    await page.locator('#import-cancel').tap();await assert.rejects(stat(join(a,'cancel.txt')),{code:'ENOENT'});
    const phone=store.devices().find(d=>d.id!==client.device.id);
    store.revoke(phone.id); await page.reload({waitUntil:'domcontentloaded'});await page.locator('#pair').waitFor();
    await page.waitForFunction(async()=>{
      const db=await new Promise(ok=>{const r=indexedDB.open('dsh-mobile-replica');r.onsuccess=()=>ok(r.result);});
      const keys=await new Promise(ok=>{const r=db.transaction('device').objectStore('device').getAllKeys();r.onsuccess=()=>ok(r.result);});
      db.close();return !keys.some(k=>String(k).startsWith('offline-history:'));
    });
    assert.deepEqual(errors,[]);console.log(engine+' 离线正文、重连去重、折叠同步、分享导入、取消粘贴通过');
  }finally{await browser.close();await stop();}
});
