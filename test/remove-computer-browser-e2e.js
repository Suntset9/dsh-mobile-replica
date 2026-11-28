import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../lib/gateway.js';
import { createStore } from '../lib/store.js';

// Only the home pairing has a loopback endpoint. The other computer exists
// solely as a saved phone record, just like a permanently offline computer.
const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
const root = await mkdtemp(join(tmpdir(), 'replica-remove-'));
process.env.REPLICA_DATA = root;
process.env.DSH_HOME = join(root, 'home');
const store = await createStore(join(root, 'store'));
const chat = store.addChat('session-home');
store.rename(chat.id, '家里的会话');
const gateway = createGateway(store, {
  async models() { return {providers:[]}; },
  async *events() { yield {type:'snapshot',messages:[],busy:false}; },
});
let gatewayOffline = false;
const server = createServer((req, res) => {
  if (gatewayOffline && req.url.startsWith('/api/m/v1/')) res.writeHead(503).end();
  else gateway.handle(req, res);
});
let browser, page;
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await pw[engine].launch({headless:true, ...(engine === 'chromium' && process.env.REPLICA_BROWSER_PATH
    ? {executablePath:process.env.REPLICA_BROWSER_PATH} : {})});
  const context = await browser.newContext({...pw.devices['iPhone 13'], defaultBrowserType:undefined});
  page = await context.newPage();
  await page.goto(origin + '/m/');
  await page.locator('#code').fill(store.invite()); await page.locator('#connect').tap();
  const title = page.locator('#title').getByText('家里的会话', {exact:true});
  await title.waitFor();
  const homeId = store.devices()[0].id;
  const otherHost = 'Offline' + 'x'.repeat(36);
  await page.evaluate(async otherHost => {
    const {openMobileDb, ownerOf} = await import('/m/outbox.js');
    const {currentComputer} = await import('/m/paired-computers.js');
    const db = await openMobileDb(), home = await currentComputer(db);
    const other = {host:otherHost, id:'b'.repeat(64), label:home.label, at:0};
    const tx = db.transaction(['device','outbox'],'readwrite'), device = tx.objectStore('device');
    device.put([home,other], 'hosts'); // A pre-0.23.5 phone can have a legacy-only pairing.
    for (const entry of [home,other]) {
      const owner = ownerOf(entry);
      tx.objectStore('outbox').put({owner, messageId:'queued-'+owner, text:'尚未发送', failed:'等待核对'});
      device.put('草稿', 'composer:'+JSON.stringify([owner,'']));
      device.put('正文', 'offline-history:'+owner+':session-example');
    }
    device.put([], 'list:'+ownerOf(other));
    device.put({parent:'home-directory'}, 'directory-admission');
    window.oldOfflinePair = other;
    await new Promise((ok,bad) => {tx.oncomplete=ok; tx.onabort=bad;});
    db.close();
  }, otherHost);
  const otherTab = await context.newPage();
  await otherTab.goto(origin + '/m/');
  await otherTab.locator('#context-host').tap();
  await otherTab.getByText('本图标已配对 2 台',{exact:true}).waitFor();
  await page.locator('#text').fill('正在编辑的内容');
  const button = name => page.getByRole('button', {name, exact:true});
  const openRemoval = async () => {
    await page.locator('#context-host').tap();
    await page.locator('#sheet-list').getByRole('button',{name:/^移除电脑/}).tap();
  };
  async function confirmRemoval(host, accept) {
    const prompt = page.waitForEvent('dialog').then(async dialog => {
      assert.ok(dialog.message().includes('编号 ' + host.slice(0,6)));
      if (accept) await dialog.accept(); else await dialog.dismiss();
    });
    await Promise.all([prompt, page.locator('#sheet-list button').filter({hasText:'编号 '+host.slice(0,6)}).tap()]);
  }
  await context.setOffline(true);
  await openRemoval();
  await confirmRemoval(otherHost, false);
  assert.equal(await page.locator('#sheet-list button').count(), 2);
  await confirmRemoval(otherHost, true);
  await page.getByText('本图标已配对 1 台',{exact:true}).waitFor();
  await otherTab.getByText('本图标已配对 1 台',{exact:true}).waitFor();
  await otherTab.close();
  await page.locator('#sheet-close').tap();
  assert.equal(await page.locator('#text').inputValue(), '正在编辑的内容');
  await title.waitFor();
  await page.locator('#menu').tap();
  assert.equal(await page.locator('#other-computers button').count(), 0);
  await page.locator('#close').tap();
  const persisted = await page.evaluate(async () => {
    const {openMobileDb, outbox, ownerOf} = await import('/m/outbox.js');
    const {currentComputer, listComputers, visitedComputers} = await import('/m/paired-computers.js');
    const db = await openMobileDb(), home = await currentComputer(db);
    const keys = await new Promise(ok => {
      const query = db.transaction('device').objectStore('device').getAllKeys();
      query.onsuccess = () => ok(query.result);
    });
    const data = {id:home.id, computers:(await listComputers(db)).length, caches:await visitedComputers(db),
      drafts:keys.filter(k=>k.startsWith('composer:')), history:keys.filter(k=>k.endsWith(':session-example')),
      admission:keys.includes('directory-admission'), homeQueue:(await outbox(db).list(ownerOf(home))).length,
      otherQueue:(await outbox(db).list(ownerOf(window.oldOfflinePair))).length};
    db.close();
    return data;
  });
  const owner = store.hostId + '/' + homeId;
  assert.deepEqual(persisted, {id:homeId, computers:1, caches:[store.hostId], drafts:['composer:'+JSON.stringify([owner,''])],
    history:['offline-history:'+owner+':session-example'], admission:true, homeQueue:1, otherQueue:0});

  // A stale window can write any of the three legacy positions, even after
  // removal. It cannot make an old pairing current or undo a fresh pairing.
  await page.evaluate(async () => {
    const {openMobileDb} = await import('/m/outbox.js');
    const {saveComputer} = await import('/m/paired-computers.js');
    const db = await openMobileDb(), old = window.oldOfflinePair;
    const tx = db.transaction('device','readwrite'), store = tx.objectStore('device');
    for (const [key, value] of [['hosts',[old]], ['current',old], ['paired-computer:'+old.host,old]]) store.put(value,key);
    await new Promise((ok,bad) => {tx.oncomplete=ok; tx.onabort=bad;});
    try { await saveComputer(db, old, {select:true}); throw new Error('旧配对被重新选中'); }
    catch (error) { if (!error.message.includes('配对已变更')) throw error; }
    db.close();
  });
  await context.setOffline(false);
  await page.reload(); await title.waitFor();
  const verified = await page.evaluate(async () => {
    const {openMobileDb} = await import('/m/outbox.js');
    const {currentComputer} = await import('/m/paired-computers.js');
    const {MobileClient} = await import('/m/client.js');
    const db = await openMobileDb(), saved = await currentComputer(db);
    const client = new MobileClient(location.origin);
    await client.resume(saved);
    const {chats} = await client.call('sessions');
    db.close(); return {id:saved.id, title:chats[0].title};
  });
  assert.deepEqual(verified, {id:homeId, title:'家里的会话'});
  assert.equal(store.devices().length, 1);
  await page.evaluate(async otherHost => {
    const {openMobileDb} = await import('/m/outbox.js');
    const {saveComputer, removeComputer} = await import('/m/paired-computers.js');
    const db = await openMobileDb(), fresh = {host:otherHost, id:'c'.repeat(64), label:'离线电脑'};
    await saveComputer(db, fresh, {select:true, paired:true});
    try { await removeComputer(db, {...fresh,id:'b'.repeat(64)}, {forgetLocally:true}); throw new Error('误删新配对'); }
    catch (error) { if (!error.message.includes('已重新配对')) throw error; }
    db.close();
  }, otherHost);
  gatewayOffline = true;
  await page.reload();
  await page.locator('#context-host').waitFor();
  await context.setOffline(true);
  await openRemoval();
  await confirmRemoval(otherHost, true);
  await title.waitFor(); // The active, offline computer was removed. Home opens from its own cache.
  await openRemoval();
  await confirmRemoval(store.hostId, true);
  await button('扫码配对').waitFor();
  assert.equal(await page.locator('#saved-computers').isVisible(), false);
  gatewayOffline = false;
  await context.setOffline(false);
  await page.locator('#code').fill(store.invite()); await page.locator('#connect').tap();
  await title.waitFor();
  assert.equal(store.devices().length, 2); // Removing on the phone never revokes the server-side record.
  console.log('PASS '+engine+' offline removal, cancel, protected home chat, keys and outbox, stale writes, active/last removal and fresh pairing');
} catch (error) {
  if (page && !page.isClosed()) console.error(await page.locator('body').innerText().catch(()=> '页面已关闭'));
  throw error;
} finally {
  await browser?.close();
  gateway.close(); server.closeAllConnections();
  await new Promise(ok=>server.close(ok));
  await rm(root,{recursive:true,force:true});
}
