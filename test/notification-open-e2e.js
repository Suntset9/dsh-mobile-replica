// Real isolated host and paired browser. Simulate the OS launch URL and the older worker's click receipt.
import assert from 'node:assert/strict';
import {withPhoneHost, until} from './phone-host-fixture.js';

const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
await withPhoneHost(async ({client,store,base,a}) => {
  async function chat(label) {
    const {id} = await client.newSession(a);
    await client.send(id, label, crypto.randomUUID());
    await until(async () => (await client.messages(id)).messages.some(m=>m.role==='assistant'), label);
    await client.rename(id,label);
    return id;
  }
  const old = await chat('之前打开的会话');
  const browser = await pw[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.REPLICA_BROWSER_PATH}:{})});
  try {
    const context = await browser.newContext({...pw.devices['iPhone 13'], defaultBrowserType:undefined});
    let page = await context.newPage();
    const errors = [];
    context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
    await page.goto(base+'/m/');
    await page.locator('#code').fill(store.invite());
    await page.locator('#connect').click();
    const selected = async label => {
      await page.waitForFunction(text=>document.getElementById('title').textContent===text,label);
      await page.locator('#messages .bubble.user').getByText(label,{exact:true}).first().waitFor();
    };
    await selected('之前打开的会话');
    await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
    const target = await chat('通知要打开的会话');
    // The newly created conversation isn't in the phone's offline list yet.
    await page.close(); page=await context.newPage();
    await page.goto(base+'/m/?session='+encodeURIComponent(target));
    await selected('通知要打开的会话');
    assert.equal(new URL(page.url()).search,'');
    await page.goto(base+'/m/#session='+encodeURIComponent(old));
    await selected('之前打开的会话');
    // On older engines a suspended window may be restored at start_url, without a message listener.
    const seed = async (id, at) => page.evaluate(async ({id,at})=>{
      const c=await caches.open('replica-notification-opens');
      await c.put('/m/notification-open/'+at+'-'+crypto.randomUUID(),new Response(id));
    },{id,at});
    await seed(old,Date.now()-3600000);
    await seed(target,Date.now());
    await page.close(); page=await context.newPage(); await page.goto(base+'/m/');
    await selected('通知要打开的会话');
    await page.waitForFunction(async()=>(await (await caches.open('replica-notification-opens')).keys()).length===0);
    // Warm hand-off closes any obstructing sheet, including when the previous chat was already open.
    await page.locator('#menu').click();
    await page.evaluate(id=>navigator.serviceWorker.dispatchEvent(new MessageEvent('message',{data:{kind:'push-open',sessionId:id}})),old);
    await selected('之前打开的会话');
    assert.equal(await page.locator('#drawer').evaluate(d=>d.open),false);
    await page.reload(); await selected('之前打开的会话');
    await page.locator('#menu').click();
    await page.locator('.list-tools summary').click();
    await page.locator('#selfcheck').click();
    await page.locator('#sheet[open]').waitFor();
    assert.match(await page.locator('#sheet-title').textContent(), /手机页面 0\.21\.2/);
    assert.deepEqual(errors,[]);
    console.log(engine+' cold notification link, missing cached chat, restored window, warm hand-off and ordinary reopen OK');
  } finally { await browser.close(); }
});
