import assert from 'node:assert/strict';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withPhoneHost,until } from './phone-host-fixture.js';
import { createLanHandler } from '../lib/lan-proxy.js';
import { mobileOrigin } from '../lib/routes.js';
import { newIdentity,publicText,protocol } from '../public/protocol.js';

const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
await withPhoneHost(async ({root,base,client,store,a}) => {
  const id = (await client.newSession(a)).id, marker = '线路验收原消息';
  await client.send(id,marker,crypto.randomUUID());
  await until(async () => (await client.messages(id)).messages.some(m => m.role === 'assistant'),'模型回复');
  const cert = join(root,'tls.pem'), key = join(root,'tls.key');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
  const tls = {key:await readFile(key),cert:await readFile(cert)};
  const other = await publicText((await newIdentity()).publicKey);
  const before = process.env.REPLICA_DATA;
  process.env.REPLICA_DATA = root;
  const routes = [];
  let browser;
  try {
    for (const name of ['主屏幕','备用线路','另一台 Mac']) {
      const server = https.createServer(tls);
      server.listen(0,'127.0.0.1'); await once(server,'listening');
      const origin = 'https://127.0.0.1:'+server.address().port;
      const route = {name,server,origin,online:true,requests:[]};
      routes.push(route);
      const handle = createLanHandler({origin,fixed:base,candidates:()=>[],expectedKey:()=>store.publicKey,log(){}});
      server.on('request',(req,res) => {
        const path = req.url.split('?')[0];
        if (!path.startsWith('/api/')) return handle(req,res);
        route.requests.push(path);
        if (!route.online || name === '另一台 Mac') {
          if (!mobileOrigin(req,res,path,origin)) return;
          if (!route.online) return res.writeHead(503).end();
          return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({publicKey:other,protocol}));
        }
        handle(req,res);
      });
    }
    await writeFile(join(root,'mobile-services.json'),JSON.stringify(routes.map((r,i) => ({id:'r'+i,kind:'route',url:r.origin+'/m/',name:r.name}))));
    browser=await pw[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.REPLICA_BROWSER_PATH,args:['--ignore-certificate-errors']}:{})});
    const context=await browser.newContext({...pw.devices['iPhone 13'],defaultBrowserType:undefined,ignoreHTTPSErrors:true});
    const page=await context.newPage(), p=selector=>page.locator(selector);
    const [home,backup,wrong]=routes;
    await page.goto(home.origin+'/m/');
    await p('#code').fill(store.invite()); await p('#connect').tap();
    await p('#messages').getByText(marker,{exact:true}).waitFor();
    await page.waitForFunction(() => Object.keys(localStorage).some(k=>k.startsWith('replica-routes:') && JSON.parse(localStorage[k]).items.length===3));
    await page.evaluate(()=>{window.routePageMarker=crypto.randomUUID();});
    const documentId=await page.evaluate(()=>window.routePageMarker), devices=store.devices().length;
    await p('#menu').tap(); await p('.list-tools summary').tap(); await p('#hosts').tap();
    const entry = title => p('#sheet-list').getByRole('button',{name:new RegExp(title)});
    await entry('远程电脑与自有线路').tap(); await entry('备用线路').tap();
    await page.waitForFunction(origin=>Object.keys(localStorage).some(k=>k.startsWith('replica-routes:') && JSON.parse(localStorage[k]).preferred===origin),backup.origin);
    await entry('自动选择线路').tap();
    await page.waitForFunction(()=>Object.keys(localStorage).some(k=>k.startsWith('replica-routes:') && JSON.parse(localStorage[k]).preferred===''));
    await p('#sheet-close').tap();
    if (await p('#drawer').isVisible()) await p('#close').tap();
    for (const route of [home,backup]) {route.online=false;route.server.closeAllConnections();}
    await p('#text').fill('同一个发件箱只送一次');await p('#send').tap();
    await p('#outbox').getByText(/同一个发件箱只送一次/).first().waitFor();
    backup.online=true;
    await page.evaluate(()=>window.dispatchEvent(new Event('online')));
    await until(async () => (await client.messages(id)).messages.some(m=>m.text==='同一个发件箱只送一次'),'备用线路投递',30000);
    assert.equal((await client.messages(id)).messages.filter(m=>m.text==='同一个发件箱只送一次').length,1);
    assert.ok(backup.requests.includes('/api/m/v1/session/send'));
    assert.ok(wrong.requests.length && wrong.requests.every(path=>path==='/api/m/v1/info'));
    assert.equal(await page.evaluate(()=>window.routePageMarker),documentId);
    assert.equal(page.url(),home.origin+'/m/');
    assert.equal(store.devices().length,devices);
    await page.reload({waitUntil:'domcontentloaded'});
    await p('#messages').getByText('同一个发件箱只送一次',{exact:true}).waitFor();
    console.log(engine+' HTTPS 两条线路保持同一页面、同一配对，离线补发一次，异机仅探测身份');
  } finally {
    if (before === undefined) delete process.env.REPLICA_DATA; else process.env.REPLICA_DATA=before;
    await browser?.close();
    await Promise.all(routes.map(({server}) => new Promise(resolve => {server.close(resolve);server.closeAllConnections();})));
  }
});
