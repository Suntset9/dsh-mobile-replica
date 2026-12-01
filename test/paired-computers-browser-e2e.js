import assert from 'node:assert/strict';
import https from 'node:https';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { createLanHandler } from '../lib/lan-proxy.js';
import { withPhoneHost } from './phone-host-fixture.js';

const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
export async function checkPairedComputers(home, other) {
  const machines = [home, other], names = ['家里的会话', '副机的会话'];
  const previousCounts = machines.map(host => host.store.devices().length);
  const cert = join(home.root, 'cert.pem'), key = join(home.root, 'key.pem');
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert], {stdio:'ignore'});
  const tls = {cert:await readFile(cert), key:await readFile(key)};
  const originalData = process.env.REPLICA_DATA, servers = [], origins = [], sessions = [];
  let browser, page;
  try {
    process.env.REPLICA_DATA = home.root;
    for (const [i, host] of machines.entries()) {
      const chat = await host.client.newSession(host.a);
      await host.client.send(chat.id,names[i],crypto.randomUUID());
      await host.client.rename(chat.id,names[i]);
      sessions.push(chat.id);
      const server = https.createServer(tls);
      server.listen(0,'127.0.0.1'); await once(server,'listening');
      const origin = 'https://127.0.0.1:' + server.address().port;
      servers.push(server); origins.push(origin);
      server.on('request', createLanHandler({ origin, fixed:host.base, candidates:()=>[],
        expectedKey:()=>host.store.publicKey, allowedOrigins:()=>origins, log(){} }));
    }
    const routes = origins.map((url,i)=>({id:'fixture-'+i,kind:'route',name:names[i],url}));
    for (const host of machines) await writeFile(join(host.root,'mobile-services.json'),JSON.stringify(routes));
    browser = await pw[engine].launch({headless:true, ...(engine==='chromium' && process.env.REPLICA_BROWSER_PATH ? {executablePath:process.env.REPLICA_BROWSER_PATH,args:['--ignore-certificate-errors']} : {})});
    const ctx = await browser.newContext({...pw.devices['iPhone 13'],defaultBrowserType:undefined,ignoreHTTPSErrors:true});
    page = await ctx.newPage();
    const shell = origins[0]+'/m/';
    await page.goto(shell);
    await page.locator('#code').fill(home.store.invite()); await page.locator('#connect').tap();
    await page.getByRole('button',{name:names[0],exact:true}).waitFor();
    // Seed a one-computer installation whose only remaining identity is "current".
    await page.evaluate(async ({next,origin})=>{
      const {openMobileDb} = await import('/m/outbox.js');
      const db = await openMobileDb(), tx = db.transaction('device','readwrite'), store = tx.objectStore('device');
      const req = store.get('current');
      req.onsuccess=()=>{
        store.put({...req.result,label:'电脑 · '+next.slice(0,6)},'current');
        store.delete('hosts');
        store.delete(IDBKeyRange.bound('paired-computer:', 'paired-computer:\uffff'));
      };
      await new Promise((ok,bad)=>{tx.oncomplete=ok;tx.onabort=tx.onerror=bad;});
      db.close();
      localStorage.setItem('replica-routes:'+next, JSON.stringify({items:[{name:'副机',origin}]}));
    }, {next:other.store.hostId,origin:origins[1]});
    await page.close(); page=await ctx.newPage();
    await page.goto(shell+'#pair='+other.store.invite());
    await page.getByRole('button',{name:names[1],exact:true}).waitFor();
    const activeAfterRefresh = await page.evaluate(async oldHost => {
      const {openMobileDb} = await import('/m/outbox.js');
      const {listComputers,saveComputer} = await import('/m/paired-computers.js');
      const db = await openMobileDb();
      const old = (await listComputers(db)).find(device => device.host === oldHost);
      await saveComputer(db, old);
      const active = await new Promise((resolve,reject) => {
        const read = db.transaction('device').objectStore('device').get('current');
        read.onsuccess = () => resolve(read.result.host);
        read.onerror = () => reject(read.error);
      });
      db.close();
      return active;
    }, home.store.hostId);
    assert.equal(activeAfterRefresh,other.store.hostId);
    await page.locator('#context-host').tap();
    await page.getByText('选择连接的电脑',{exact:true}).waitFor();
    await page.getByText('本图标已配对 2 台',{exact:true}).waitFor();
    const rows=page.locator('#sheet-list button[aria-pressed]');
    assert.equal(await rows.count(),2);
    assert.notEqual(await rows.nth(0).locator('.label').textContent(),await rows.nth(1).locator('.label').textContent());
    await page.locator('#sheet-close').tap();
    await page.reload(); await page.getByRole('button',{name:names[1],exact:true}).waitFor();
    await page.locator('#menu').tap();
    const alternate=page.locator('#other-computers button');
    await alternate.tap();
    await page.locator('#chats .chat-main').filter({hasText:names[0]}).waitFor();
    await alternate.tap();
    await page.locator('#chats .chat-main').filter({hasText:names[1]}).waitFor();
    assert.equal(page.url(),shell);
    for (const [i, host] of machines.entries()) assert.equal(host.store.devices().length, previousCounts[i]+1);
    // Match the iPhone flow: scan the home computer while viewing the other one.
    await page.locator('#drawer-computer-picker').tap();
    await page.getByRole('button',{name:/再连一台电脑/}).tap();
    await page.locator('#scan-pair').tap();
    const qr = await QRCode.toBuffer(shell+'#pair='+home.store.invite());
    await page.locator('#pair-photo').setInputFiles({name:'home.png',mimeType:'image/png',buffer:qr});
    await page.getByText('本图标已配对 2 台',{exact:true}).waitFor();
    assert.equal(await rows.count(),2);
    await page.locator('#sheet-close').tap();
    await page.evaluate(async () => {
      const {openMobileDb} = await import('/m/outbox.js');
      const db = await openMobileDb(), tx = db.transaction('device','readwrite');
      tx.objectStore('device').put([], 'hosts'); // A still-open older shell rewrites its list.
      await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=tx.onerror=reject;});
      db.close();
    });
    await page.reload();
    await page.getByRole('button',{name:names[0],exact:true}).waitFor();
    // Hold the old computer's list request across a completed switch. Its late
    // rejection must not revoke the selected computer or erase either pairing.
    await page.evaluate(oldUrl => {
      const fetch = window.fetch.bind(window);
      window.fetch = (url, options) => {
        if (url !== oldUrl || options?.method !== 'POST') return fetch(url, options);
        window.fetch = fetch;
        return new Promise(resolve => {
          window.finishOldListRequest = () => resolve(Response.json({error:'设备已撤销'}, {status:401}));
        });
      };
    }, origins[0]+'/api/m/v1/sessions');
    await page.locator('#menu').tap();
    await page.waitForFunction(()=>typeof window.finishOldListRequest === 'function');
    await alternate.tap();
    await page.locator('#chats .chat-main').filter({hasText:names[1]}).waitFor();
    await page.evaluate(()=>window.finishOldListRequest());
    await page.locator('#drawer-computer-picker').tap();
    await page.getByText('本图标已配对 2 台',{exact:true}).waitFor();
    await page.locator('#sheet-close').tap();
    await alternate.tap();
    await page.locator('#chats .chat-main').filter({hasText:names[0]}).waitFor();
    // Cold start on a different computer, then a live tap back. No extra pairing and no stale chat.
    const selected=async i=>{
      await page.waitForFunction(title=>document.getElementById('title').textContent===title,names[i]);
      await page.locator('#messages .bubble.user').getByText(names[i],{exact:true}).first().waitFor();
      const codex = machines[i].client.engine === 'codex';
      const author = codex ? 'Codex' : 'DSH';
      const mark = codex ? '/m/chatgpt-app.png' : '/m/whale.svg';
      const speakers = page.locator('#messages .speaker');
      await speakers.first().waitFor({state:'attached'});
      for (const text of await speakers.allTextContents()) assert.equal(text, author);
      assert.deepEqual(await page.locator('[data-mobile-name]').allTextContents(), [author+' Mobile', author+' Mobile']);
      // A newly arrived snapshot can replace the cached message nodes during a reconnect.
      await page.waitForFunction(({codex, mark}) => {
        const icons = document.querySelectorAll('#messages .speaker, #drawer-title .brand-mark, #empty .brand-mark');
        return icons.length >= 3 && Array.from(icons).every(el => {
          const style = getComputedStyle(el, el.matches('.speaker') ? '::before' : null);
          return codex ? style.backgroundImage.includes(mark) && style.maskImage === 'none'
            : style.maskImage.includes(mark) && style.backgroundImage === 'none';
        });
      }, {codex, mark});
      if (codex) {
        const size = await page.evaluate(async url => {
          await navigator.serviceWorker.ready;
          const cached = await caches.match(url, {ignoreVary:true});
          if (!cached) throw new Error('Missing cached conversation icon');
          const source = URL.createObjectURL(await cached.blob());
          try {
            const icon = new Image();
            icon.src = source;
            await icon.decode();
            return [icon.naturalWidth, icon.naturalHeight];
          } finally { URL.revokeObjectURL(source); }
        }, mark);
        assert.deepEqual(size, [256, 256]);
      }
    };
    // The home PWA shell remains available while its previously selected gateway is offline.
    const offlineHome=route=>route.abort('connectionrefused');
    await ctx.route(origins[0]+'/api/m/v1/**',offlineHome);
    await page.close();page=await ctx.newPage();
    await page.goto(shell+'open/'+sessions[1]+'?computer='+other.store.hostId);
    await selected(1);
    await page.emulateMedia({colorScheme:'dark'});
    await ctx.route(origins[1]+'/api/m/v1/**',offlineHome);
    await page.goto(shell);
    await page.locator('#history-hint').waitFor();
    await selected(1);
    await ctx.unroute(origins[1]+'/api/m/v1/**',offlineHome);
    await ctx.unroute(origins[0]+'/api/m/v1/**',offlineHome);
    await page.emulateMedia({colorScheme:'light'});
    // Use the browser's real service worker container to verify the two scopes can coexist.
    const scopes=await page.evaluate(async hosts=>{
      const {computerPushRegistration}=await import('/m/push-registration.js');
      const workers=navigator.serviceWorker,primary=await workers.ready;
      for (const host of hosts) {
        if (primary.pushManager) assertRegistration(await computerPushRegistration(workers,host,'fixture-key',()=>false,true));
        else await workers.register('/m/push-worker.js',{scope:'/m/push-host/'+host+'/'});
      }
      function assertRegistration(reg){if(!reg?.active)throw Error('scoped registration did not activate');}
      return (await navigator.serviceWorker.getRegistrations()).map(r=>new URL(r.scope).pathname);
    },machines.map(machine=>machine.store.hostId));
    for(const machine of machines)assert.ok(scopes.includes('/m/push-host/'+machine.store.hostId+'/'));
    await page.evaluate(data=>navigator.serviceWorker.dispatchEvent(new MessageEvent('message',{data})),
      {kind:'push-open',sessionId:sessions[0],hostId:home.store.hostId});
    await selected(0);
    console.log('PASS '+engine+' cold and live cross-computer notification opens reached the matching conversation and message');
    console.log('PASS '+engine+' kept both computers through legacy migration, in-app QR pairing, an old list overwrite, a late 401, reopening and two-way switching');
  } catch (error) {
    if (page && !page.isClosed()) console.error(await page.evaluate(() => ({
      title:document.getElementById('title')?.textContent,
      chats:document.getElementById('chats')?.innerText,
      drawer:document.getElementById('drawer')?.open,
      status:document.getElementById('status')?.textContent,
    })).catch(()=>null));
    throw error;
  } finally {
    await browser?.close();
    await Promise.all(servers.map(server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})));
    if (originalData === undefined) delete process.env.REPLICA_DATA; else process.env.REPLICA_DATA=originalData;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await withPhoneHost(home => withPhoneHost(other => checkPairedComputers(home, other)));
