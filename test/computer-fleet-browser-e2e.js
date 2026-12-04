import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/store.js';
import { createGateway } from '../lib/gateway.js';
import { createPanel } from '../lib/panel.js';
import { localAdminChat } from '../lib/admin-chat.js';
import { chatOwner } from '../public/admin-chat-policy.js';
import worker from '../cloud/worker.js';
import { digestToken, directoryLanName, directoryOrigin, encodeRecord } from '../public/computer-routes.js';
import { fleetFixture } from './fixtures/computer-fleet.js';

const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
const browser = await pw[engine].launch({headless:true, ...(process.env.REPLICA_BROWSER_PATH ? {executablePath:process.env.REPLICA_BROWSER_PATH} : {})});
const root = await mkdtemp(join(tmpdir(),'replica-fleet-'));
const {env,call,parentWriter,parent,grant,values} = await fleetFixture();
const token = () => randomBytes(32).toString('base64url');
const hosts = [];
const verifier = http.createServer(async (req,res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const result = await worker.fetch(new Request(directoryOrigin + req.url, {method:req.method,
    headers:req.headers, body:Buffer.concat(chunks)}),env);
  res.writeHead(result.status,{'Content-Type':'application/json'}).end(Buffer.from(await result.arrayBuffer()));
}).listen(0,'127.0.0.1');
await once(verifier,'listening');
try {
  for (const [i,label] of ['家里的 Mac','办公室 Windows · Codex'].entries()) {
    const store = await createStore(join(root,String(i)));
    const writer = i ? token() : parentWriter, slot = await digestToken(writer);
    const reader = {id:slot,key:token()}, origin = i ? 'https://office-fixture.trycloudflare.com' : directoryOrigin;
    const entries = [{origin,name:'公网'}], admission = {parent,token:grant};
    const network = {descriptor:()=>({items:entries,label,discovery:reader,enrolled:true,admission})};
    network.status = () => ({label, origin});
    network.adminChat = localAdminChat({store,slot,writer,directory:'http://127.0.0.1:'+verifier.address().port,
      changed:()=>{},signal:new AbortController().signal});
    const sessions = [], messages = [], addedSessions = new Map(), liveFrames = [], receivedPhotos = [];
    const snapshot = id => {
      const rows = addedSessions.get(id) || messages;
      return {messages:rows,cursor:rows.length,busy:false,hasMore:false};
    };
    const host = {engine:i ? 'codex' : undefined,list:async()=>sessions,models:async()=>({groups:[]}),
      search:async()=>({items:[],hasMore:false}), resolveWorkspace:async cwd=>({path:cwd || root}),
      async create(cwd,workspaceId,id) {
        sessions.push({id,cwd,title:'新对话',createdAt:1,updatedAt:1});
        addedSessions.set(id,[]); return id;
      },
      history:async id=>snapshot(id), async *events(id) {yield {type:'snapshot',...snapshot(id)}; yield* liveFrames;},
      async send(id,text,messageId,images) {
        receivedPhotos.push(...images);
        const chat = sessions.find(chat=>chat.id===id); assert.ok(chat);
        const rows = addedSessions.get(id) || messages;
        rows.push({seq:rows.length+1,role:'user',text},{seq:rows.length+2,role:'assistant',text:label+' 已收到 '+text});
        if (addedSessions.has(id)) chat.title = text;
      },
      workspaces:async()=>({items:[
        {id:'fixture-project',name:'桌面主项目',path:root,default:true,nativeProject:!!i,sessionIds:sessions.map(chat=>chat.id)},
        {id:'empty-project',name:'尚无会话的项目',path:join(root,'empty'),nativeProject:!!i,sessionIds:[]},
      ],roots:[root],defaultId:'fixture-project'}), workspaceFlags:()=>({archived:new Set(),pinned:new Set()})};
    if (i) {
      host.actions = new Set(('pair device/access session/read sessions events/stream session/new session/send session/delivery session/messages session/stop session/queue models session/select-model workspace/list routes/list sidebar/folds question/list approval/list file/list codex/image codex/progress session/search').split(' '));
      host.capabilities = {nativeQueue:true,codexActions:[...host.actions]};
    }
    const files = {list:async()=>({entries:[{name:'工作台验收.txt',dir:false}]})};
    const panel = createPanel({store,network,root,version:'0.0.0'});
    const gateway = createGateway(store,host,files,null,undefined,null,panel,null,null,null,network);
    const server = http.createServer(gateway.handle).listen(0,'127.0.0.1');
    await once(server,'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    let stamp=0;
    const announce = async (publicOrigin = origin) => {
      stamp = Math.max(Date.now(),stamp+1);
      const record = await encodeRecord(reader,store.hostId,entries,stamp);
      const adminChat = network.adminChat.publication(publicOrigin);
      assert.equal((await call(slot,'PUT',writer,{...record,delegateHash:await digestToken(grant),
        ...(adminChat ? {adminChat,machine:{fingerprint:store.hostId}} : {})})).status,200);
    };
    if (i) assert.equal((await call(slot+'/allow','POST',grant,undefined,{'X-Directory-Parent':parent})).status,200);
    await announce();
    hosts.push({store,gateway,server,base,origin,slot,announce,sessions,messages,liveFrames,receivedPhotos,label,stop:()=>call(slot+'/stopped','POST',writer,{stamp})});
  }
  env.ASSETS = {fetch:req => fetch(hosts[0].base + new URL(req.url).pathname)};
  // Playwright's route.fulfill buffers a whole response. End each fixture stream
  // after its first encrypted snapshot so the browser can render it and follow again.
  async function firstSnapshot(host,url) {
    const controller = new AbortController(), count = 1 + host.liveFrames.length;
    try {
      const response = await fetch(host.base+url.pathname+url.search,{signal:controller.signal});
      if (!response.ok) return new Response(await response.arrayBuffer(),{status:response.status, headers:{'Content-Type':'application/json'}});
      let frame = '';
      for await (const chunk of response.body) {
        frame += Buffer.from(chunk).toString('utf8');
        if (frame.split('\n\n').length > count) return new Response(frame,{headers:{'Content-Type':'text/event-stream'}});
      }
      throw new Error('Missing encrypted snapshot');
    } finally { controller.abort(); }
  }
  async function context(mobile=false) {
    const ctx=await browser.newContext({viewport:mobile ? {width:390,height:844} : {width:1150,height:820},serviceWorkers:'block'});
    await ctx.routeWebSocket(/^wss:\/\/office-fixture\.trycloudflare\.com\/api\/m\/v1\/events\/stream\?/,async socket=>{
      const response = await firstSnapshot(hosts[1],new URL(socket.url()));
      if (response.ok) socket.send(Buffer.from(await response.arrayBuffer()));
      socket.close();
    });
    await ctx.route('**/*',async route => {
      const req=route.request(), url=new URL(req.url());
      const host=hosts.find(h=>h.origin===url.origin);
      if(!host) return route.abort();
      const options={method:req.method(),body:req.postDataBuffer() || undefined};
      let res;
      if(url.pathname.startsWith('/api/m/v1/')) {
        if(options.method==='OPTIONS') res = new Response(null,{status:204});
        else if (url.pathname.endsWith('/events/stream')) res = await firstSnapshot(host,url);
        else res = await fetch(host.base+url.pathname+url.search,{...options,headers:{'Content-Type':'application/json'}});
      } else {
        const headers=await req.allHeaders();
        // WebKit finalizes its Cookie header after Playwright's routing callback.
        if (url.pathname.startsWith('/directory/v1/admin') && !headers.cookie) {
          headers.cookie=(await ctx.cookies([url.href])).map(c=>c.name+'='+c.value).join('; ');
        }
        res=await worker.fetch(new Request(url,{...options,headers}),env);
      }
      const headers=Object.fromEntries(res.headers);
      delete headers['content-length']; delete headers['content-encoding'];
      if(url.pathname.startsWith('/api/')) Object.assign(headers,{
        'access-control-allow-origin':directoryOrigin,'access-control-allow-methods':'POST, GET','access-control-allow-headers':'Content-Type',
      });
      await route.fulfill({status:res.status,headers,body:Buffer.from(await res.arrayBuffer())});
    });
    return ctx;
  }
  const phone = await context(true), page = await phone.newPage();
  const manager = directoryOrigin + '/m/computers.html';
  await page.goto(manager);
  await page.locator('#fleet-empty').waitFor();
  await page.locator('#fleet-pair').click();
  for (const [i,h] of hosts.entries()) {
    if(i) await page.goto(directoryOrigin+'/m/#add-computer');
    await page.getByRole('button',{name:'返回电脑管理'}).waitFor();
    await page.locator('#code').fill(h.store.invite() + (i ? '.office-fixture' : ''));
    await page.locator('#connect').click();
    try { await page.locator('#chat').waitFor(); } catch (error) {
      console.error('Pairing step',i+1, await page.locator('#pair [role="status"], #pair-error, #notice').allTextContents());
      throw error;
    }
    await page.locator('#menu').click();
    await page.locator('#drawer .fleet-entry').click();
  }
  const running = p => p.locator('.fleet-status[data-state="running"]');
  await running(page).nth(1).waitFor();
  assert.deepEqual((await page.locator('.fleet-service strong').allTextContents()).sort(),['Codex','DeepSeek Harness']);
  await page.locator('#fleet-invite').click();
  await page.locator('#share-url').waitFor();
  const url = await page.locator('#share-url').inputValue();
  const remoteCtx=await context(), remote=await remoteCtx.newPage();
  await remote.goto(url); await running(remote).nth(1).waitFor();
  assert.equal(remote.url(),manager);
  assert.equal(await remote.locator('.fleet-service button').count(),0);
  assert.equal(await remote.evaluate(async () => {
    const {openMobileDb}=await import('/m/outbox.js'), {listComputers}=await import('/m/paired-computers.js');
    return (await listComputers(await openMobileDb())).length;
  }),0);
  const third=await context(), intruder=await third.newPage();
  await intruder.goto(url);
  await intruder.getByText('链接已使用或过期',{exact:false}).waitFor();
  assert.equal(await intruder.locator('.fleet-service').count(),0);
  await third.close();
  // The phone goes away. Reporting and visibility are independent of the chat client.
  await page.close();
  assert.equal((await hosts[1].stop()).status,200);
  await remote.locator('#fleet-refresh').click();
  await remote.getByText('已停止',{exact:true}).waitFor();
  await hosts[1].announce();
  await remote.reload(); await running(remote).nth(1).waitFor();
  const row=values.get('route:'+parent); values.set('route:'+parent,{...row,seenAt:Date.now()-150000});
  await remote.locator('#fleet-refresh').click(); await remote.getByText('心跳超时',{exact:true}).waitFor();
  // The owner removes one computer through the regular chat UI. The read-only browser sees the same list.
  const original=await phone.newPage();
  await original.goto(directoryOrigin+'/m/');
  await original.locator('#context-host').click();
  await original.getByRole('button',{name:/移除电脑/}).click();
  original.once('dialog',dialog=>dialog.accept());
  await original.getByRole('button',{name:/家里的 Mac/}).click();
  await original.getByText('本图标已配对 1 台',{exact:true}).waitFor();
  await original.goto(manager);
  await original.locator('#fleet-refresh:enabled').waitFor();
  await remote.locator('#fleet-refresh').click();
  await remote.waitForFunction(()=>document.querySelectorAll('.fleet-service').length===1);
  original.once('dialog',dialog=>dialog.accept());
  await original.locator('#fleet-revoke').click();
  await original.getByText('已收回其他浏览器的查看授权',{exact:true}).waitFor();
  await remote.locator('#fleet-refresh').click();
  await remote.getByText('查看授权已失效，请在原手机生成新的查看链接。',{exact:true}).waitFor();
  assert.equal(await remote.locator('.fleet-service').count(),0);
  // A fresh administrator browser has no phone pairing. Its session is separate
  // from the read-only fleet grant. The OAuth/PKCE round trip is tested in computer-admin.test.js.
  env.ADMIN_GITHUB_USER_ID=chatOwner.id;
  const adminContext=await context(), dashboard=await adminContext.newPage();
  await dashboard.goto(directoryOrigin+'/admin'); await dashboard.getByRole('link',{name:'使用 GitHub 登录'}).waitFor();
  const session=token();
  values.set('admin-session:'+await digestToken(session),{id:chatOwner.id,login:'owner-fixture',until:Date.now()+300000});
  await adminContext.addCookies([{name:'__Host-dsh-admin',value:session,url:directoryOrigin+'/',secure:true,httpOnly:true,sameSite:'Lax'}]);
  const candidate=token(), candidateId=await digestToken(candidate), candidateFingerprint=token();
  const candidateRecord={stamp:Date.now(),box:{iv:'a'.repeat(16),data:'b'.repeat(64)},
    delegateHash:await digestToken(token()),machine:{name:'Windows 实验机',platform:'win32',engine:'codex',version:'0.4.0',fingerprint:candidateFingerprint}};
  assert.equal((await call(candidateId,'PUT',candidate,candidateRecord)).status,403);
  await dashboard.reload(); await dashboard.getByText('@owner-fixture').waitFor();
  const buttonFor = (list,id) => dashboard.locator(list + ' button[data-service-id="'+id+'"]');
  const group = type => dashboard.locator('#services details[data-engine="'+type+'"]');
  assert.equal(await buttonFor('#services',candidateId).count(),0);
  assert.equal(await dashboard.locator('[data-filter="all"] span').textContent(),'2');
  const lookup = dashboard.getByRole('searchbox');
  await lookup.fill(candidateFingerprint.slice(0,12));
  const found = dashboard.locator('#services .row');
  assert.equal(await found.count(),1);
  assert.equal(await group('codex').locator('.group-count').textContent(),'1 个服务');
  assert.equal(await group('dsh').isVisible(),false);
  await found.getByText(candidateFingerprint.slice(0,12),{exact:true}).waitFor();
  await found.getByText(candidateId.slice(0,8),{exact:true}).waitFor();
  await found.getByText('待批准',{exact:true}).waitFor();
  await lookup.fill('没有这台电脑'); await dashboard.getByText('没有匹配的服务。').waitFor();
  await lookup.fill('');
  await dashboard.locator('[data-filter="pending"]').click(); assert.equal(await dashboard.locator('.row').count(),1);
  await dashboard.getByRole('button',{name:'管理 Windows 实验机'}).click();
  await dashboard.getByRole('dialog',{name:'Windows 实验机 · Codex',exact:true}).waitFor();
  await dashboard.locator('#editor').getByText(candidateFingerprint.slice(0,12),{exact:true}).waitFor();
  await dashboard.locator('#editor').getByText(candidateId.slice(0,8),{exact:true}).waitFor();
  assert.equal(await dashboard.locator('#legacy-lookup').isVisible(),false);
  assert.equal(await dashboard.getByRole('button',{name:'移除历史登记'}).count(),0);
  await dashboard.locator('#action').click(); await dashboard.getByText('目前没有待批准的申请。').waitFor();
  assert.equal(await dashboard.locator('[data-filter="all"] span').textContent(),'3');
  assert.equal((await call(candidateId,'PUT',candidate,{...candidateRecord,stamp:Date.now()+1})).status,200);
  await dashboard.locator('[data-filter="all"]').click(); await dashboard.locator('#refresh').click();
  await dashboard.getByRole('button',{name:'管理 Windows 实验机'}).click(); await dashboard.locator('#alias').fill('办公室');
  await dashboard.getByRole('button',{name:'保存',exact:true}).click(); await dashboard.getByText('办公室',{exact:true}).waitFor();
  // Legacy heartbeats stored only an encrypted route. Keep a current unnamed
  // service visible, and keep identifiable offline computers in the main list.
  const historicalSlot = token(), unnamedLive = token(), namedOffline = token(), retiredSlot = token();
  const oldStamp = Date.now() - 3600000;
  values.set('blocked:'+retiredSlot,{seen:oldStamp,meta:{}});
  for (const [id, stamp, meta] of [
    [historicalSlot,oldStamp,{}], [unnamedLive,Date.now(),{}],
    [namedOffline,oldStamp,{name:'出差的电脑',engine:'dsh'}],
  ]) {
    values.set('allow:'+id,true);
    values.set('route:'+id,{stamp,meta,box:candidateRecord.box});
  }
  const unknownRequest = token();
  values.set('candidate:'+unknownRequest,{seen:Date.now(),meta:{}});
  await dashboard.locator('#refresh').click();
  await buttonFor('#services',unnamedLive).waitFor();
  assert.equal(await group('unknown').locator('button[data-service-id="'+unnamedLive+'"]').count(),1);
  await buttonFor('#services',namedOffline).waitFor();
  assert.equal(await buttonFor('#services',historicalSlot).count(),0);
  assert.equal(await buttonFor('#services',unknownRequest).count(),0);
  await dashboard.locator('[data-filter="pending"]').click();
  await buttonFor('#services',unknownRequest).click();
  await dashboard.getByRole('heading',{name:'待识别的登记申请'}).waitFor();
  await dashboard.locator('#editor').getByText('未上报',{exact:true}).waitFor();
  await dashboard.getByText('申请方尚未上报电脑名称和服务类型。').waitFor();
  await dashboard.locator('#legacy-lookup summary').click();
  await dashboard.getByText(directoryLanName(unknownRequest),{exact:true}).waitFor();
  await dashboard.getByRole('button',{name:'关闭',exact:true}).click();
  values.set('candidate:'+unknownRequest,{seen:oldStamp,meta:{}});
  await dashboard.locator('#refresh').click();
  await dashboard.locator('#refresh:enabled').waitFor();
  await buttonFor('#services',unknownRequest).waitFor();
  await dashboard.locator('[data-filter="all"]').click();
  assert.equal(await dashboard.locator('#history').evaluate(d=>d.open),false);
  await lookup.fill(historicalSlot.slice(0,8));
  assert.equal(await dashboard.locator('#services .row').count(),1);
  await buttonFor('#services',historicalSlot).waitFor(); await lookup.fill('');
  await dashboard.locator('#history summary').click();
  assert.equal(await dashboard.locator('#history-count').textContent(),'2');
  await buttonFor('#history-services',historicalSlot).click();
  assert.equal(await buttonFor('#history-services',unknownRequest).count(),0);
  await dashboard.locator('#identity-help').waitFor();
  await dashboard.locator('#alias').fill('备用电脑');
  await dashboard.getByRole('button',{name:'保存',exact:true}).click();
  await buttonFor('#services',historicalSlot).waitFor();
  assert.equal(await buttonFor('#history-services',historicalSlot).count(),0);
  assert.equal(await dashboard.locator('#history-count').textContent(),'1');
  await buttonFor('#history-services',retiredSlot).click();
  const remove = dashboard.getByRole('button',{name:'移除历史登记'});
  dashboard.once('dialog',dialog=>dialog.dismiss());
  await remove.click();
  assert.equal(await remove.isVisible(),true);
  assert.equal(await buttonFor('#history-services',retiredSlot).count(),1);
  let confirmation;
  dashboard.once('dialog',async dialog=>{confirmation=dialog.message(); await dialog.accept();});
  await remove.click();
  await dashboard.getByText('已移除历史登记 ' + retiredSlot.slice(0,8) + '。',{exact:true}).waitFor();
  assert.ok(confirmation.includes(retiredSlot.slice(0,8)));
  await dashboard.reload();
  await buttonFor('#services',historicalSlot).waitFor();
  assert.equal(await dashboard.locator('#history').isVisible(),false);
  await lookup.fill(retiredSlot.slice(0,8));
  await dashboard.getByText('没有匹配的服务。').waitFor(); await lookup.fill('');
  await dashboard.locator('[data-filter="running"]').click();
  assert.equal(await buttonFor('#services',historicalSlot).count(),0);
  await buttonFor('#services',unnamedLive).waitFor();
  await dashboard.locator('[data-filter="all"]').click();
  // The original phone still knows the Windows pairing. Signing in there can
  // name an offline registration for every browser without contacting Windows.
  const windows = hosts[1], windowsKey = 'route:' + windows.slot;
  values.set(windowsKey,{...values.get(windowsKey),meta:{name:'办公室 Windows',engine:'codex'},stamp:oldStamp,seenAt:oldStamp,stoppedAt:oldStamp});
  await phone.addCookies(await adminContext.cookies());
  const phoneAdmin = await phone.newPage(), reports = [];
  phoneAdmin.on('request', req => {
    if (new URL(req.url()).pathname.endsWith('/identify')) reports.push(req.postDataJSON());
  });
  await phoneAdmin.goto(directoryOrigin + '/admin');
  await phoneAdmin.locator('#services').getByText(windows.store.hostId.slice(0,12),{exact:true}).waitFor();
  assert.deepEqual(reports,[{name:'办公室 Windows',engine:'codex',fingerprint:windows.store.hostId}]);
  assert.equal(values.get(windowsKey).seenAt,oldStamp);
  assert.equal(values.get(windowsKey).stoppedAt,oldStamp);
  await dashboard.locator('#refresh').click();
  await dashboard.getByText('办公室 Windows',{exact:true}).waitFor();
  assert.match(await buttonFor('#services',windows.slot).locator('..').innerText(),/已停止/);
  await phoneAdmin.close();
  for(const [width,colorScheme] of [[360,'dark'],[390,'light'],[1150,'dark']]) {
    await dashboard.emulateMedia({colorScheme});
    await dashboard.setViewportSize({width,height:800});
    assert.equal(await dashboard.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  }
  if(process.env.REPLICA_FLEET_SCREENSHOT) {
    await dashboard.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    await dashboard.screenshot({path:process.env.REPLICA_FLEET_SCREENSHOT,fullPage:true});
  }
  // Two services can share their display name and even the ID of a conversation.
  const [home,office] = hosts;
  for (const h of hosts) {
    const key='route:'+h.slot, record=values.get(key);
    values.set(key,{...record,stamp:Date.now(),seenAt:Date.now(),stoppedAt:0,
      meta:{name:'同名电脑',engine:h===home?'dsh':'codex',fingerprint:h.store.hostId}});
    h.sessions.push({id:'session-same-id',title:h.label+'的会话',cwd:join(root,'internal-worktree'),desktop:true});
  }
  const linkFor = h => dashboard.locator('a.chat-link[data-service-id="'+h.slot+'"]');
  await dashboard.locator('#refresh').click();
  for (const [type,label,h] of [['codex','Codex',office],['dsh','DeepSeek Harness',home]]) {
    const section = dashboard.getByRole('group',{name:label,exact:true});
    await section.getByRole('link',{name:'打开会话 · 同名电脑 · '+label,exact:true}).waitFor();
    const target = new URL(await linkFor(h).getAttribute('href'),directoryOrigin);
    assert.equal(new URLSearchParams(target.hash.slice(1)).get('registration'),h.slot);
    assert.equal(await group(type).locator('.group-count').textContent(),(await section.locator('.row').count())+' 个服务');
  }
  await group('codex').locator('summary').click();
  await dashboard.locator('#refresh').click(); await dashboard.locator('#refresh:enabled').waitFor();
  assert.equal(await linkFor(office).isVisible(),false);
  await lookup.fill('同名电脑');
  assert.deepEqual(await dashboard.locator('#services details:visible .group-count').allTextContents(),['1 个服务','1 个服务']);
  assert.equal(await linkFor(office).isVisible(),true);
  await lookup.fill('deepseek');
  assert.deepEqual(await dashboard.locator('#services details:visible summary strong').allTextContents(),['DeepSeek Harness']);
  await lookup.fill('');
  assert.equal(await linkFor(office).isVisible(),false);
  await group('codex').locator('summary').click();
  const otherTicket = home.store.invite(), received = '网页验收';
  for (const [i,h] of [office,home,office].entries()) {
    const link = linkFor(h);
    if (i===1) {
      await dashboard.evaluate(async hostId => {
        const cache = await caches.open('replica-notification-opens');
        await cache.put('/m/notification-open/'+(Date.now()-5000)+'-fixture',
          new Response(JSON.stringify({sessionId:'session-same-id',hostId})));
      },office.store.hostId);
      const blank = await link.locator('xpath=ancestor::article').boundingBox();
      await dashboard.mouse.click(blank.x+blank.width/2,blank.y+8);
    } else if (i===2) { await link.focus(); await dashboard.keyboard.press('Enter'); }
    else await link.click();
    await dashboard.locator('#admin-connection').getByText('等待后台连接。',{exact:false}).waitFor();
    assert.equal(await dashboard.locator('#scan-pair').isVisible(),false);
    await dashboard.getByRole('button',{name:'使用设备配对',exact:true}).click();
    if (i<2) {
      await dashboard.locator('#pair-target').getByText('同名电脑',{exact:false}).waitFor();
      if (!i) {
        await dashboard.locator('#code').fill(otherTicket); await dashboard.locator('#connect').click();
        await dashboard.getByText('这个配对码属于另一台网关。',{exact:false}).waitFor();
        await dashboard.reload();
        await dashboard.locator('#pair-target').getByText(h.store.hostId.slice(0,12),{exact:false}).waitFor();
      }
      await dashboard.locator('#code').fill(h===home?otherTicket:h.store.invite()+'.office-fixture');
      await dashboard.locator('#connect').click();
    }
    const chat = dashboard.locator('#drawer').getByText(h.sessions[0].title,{exact:true});
    await chat.click();
    assert.equal(await dashboard.locator('#title').textContent(),h.sessions[0].title);
    if (i<2) {
      await dashboard.locator('#text').fill(received);
      await dashboard.locator('#send').click();
      await dashboard.locator('#messages').getByText(h.label+' 已收到 '+received,{exact:true}).waitFor();
    }
    await dashboard.goBack();
    await dashboard.getByText('@owner-fixture').waitFor();
  }
  assert.ok(hosts.every(h=>h.messages.length===2));
  const fresh = await context();
  await fresh.addCookies(await adminContext.cookies());
  const freshList = await fresh.newPage();
  const setAccess = async (h, enabled, scope) => {
    const res = await fetch(h.base+'/m/panel/admin-chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled,scope})});
    assert.equal(res.status,200); await h.announce();
  };
  // Both services allow the workspace. Only the selected one loses its public address.
  for (const h of hosts) await setAccess(h,true,'workspace');
  for (const [entry,h] of [['saved link',home],['dashboard',office]]) {
    const target = new URLSearchParams({registration:h.slot,computer:h.store.hostId,label:h.label});
    const beforeOutage = h.store.devices().length;
    await h.announce('');
    if (entry === 'saved link') await freshList.goto(directoryOrigin+'/admin/chat#'+target);
    else {
      await freshList.goto(directoryOrigin+'/admin');
      await freshList.locator('a.chat-link[data-service-id="'+h.slot+'"]').click();
    }
    const standby = freshList.locator('#admin-connection');
    await standby.getByText('等待后台连接。',{exact:false}).waitFor();
    assert.equal(await freshList.locator('#scan-pair').isVisible(),false);
    assert.equal(await freshList.locator('#chat').isVisible(),false);
    await h.announce();
    if (entry === 'dashboard') await standby.getByRole('button',{name:'立即重试'}).click();
    await freshList.locator('html[data-admin-scope="workspace"] #chats').getByText(h.sessions[0].title,{exact:true}).waitFor({timeout:35000});
    assert.equal(await freshList.locator('body').getAttribute('data-engine'),h===home?'dsh':'codex');
    assert.equal(h.store.devices().length,beforeOutage);
  }
  const outageTarget = new URLSearchParams({registration:office.slot,computer:office.store.hostId,label:office.label});
  await freshList.route('**/directory/v1/admin/'+office.slot+'/chat',
    route => route.fulfill({status:502,contentType:'text/plain',body:'Bad Gateway'}),{times:1});
  await freshList.goto(directoryOrigin+'/admin/chat#'+outageTarget);
  await freshList.locator('#admin-connection').getByText('暂时连不上网关，恢复后会自动重试。').waitFor();
  await freshList.locator('#admin-retry').click();
  await freshList.getByRole('heading',{name:office.sessions[0].title}).waitFor();
  const signedOut = await context(), denied = await signedOut.newPage();
  await denied.goto(directoryOrigin+'/admin/chat#'+outageTarget);
  await denied.locator('#chat-reconnect').getByText('请用管理员的 GitHub 账号重新登录。').waitFor();
  assert.equal(await denied.locator('#pair').isVisible(),false);
  assert.equal(await denied.locator('#admin-use-pair').isVisible(),false);
  await signedOut.close();
  for (const h of hosts) {
    const deviceCount = h.store.devices().length;
    if (h === office) h.sessions[0].cwd = join(root,'empty');
    await setAccess(h,true,'chat');
    await freshList.goto(directoryOrigin+'/admin');
    await freshList.locator('a.chat-link[data-service-id="'+h.slot+'"]').click();
    await freshList.getByRole('heading',{name:h.sessions[0].title}).waitFor();
    await freshList.locator('#chat-scope-note').waitFor();
    await freshList.locator('#chats').getByText('桌面主项目',{exact:true}).waitFor();
    assert.equal(await freshList.locator('#chats').getByText('尚无会话的项目').count(),0);
    assert.equal(await freshList.locator('#model-chip').isVisible(),false);
    await setAccess(h,true,'workspace'); await freshList.reload();
    await freshList.locator('html[data-admin-scope="workspace"] #chats').getByText('尚无会话的项目').waitFor();
    if (h === office) {
      assert.equal(await freshList.locator('#chat-project').textContent(),'桌面主项目');
      await freshList.locator('#chats').getByText('暂无聊天',{exact:true}).waitFor();
      const projectOf = await freshList.locator('#chats [data-chat="session-same-id"]').evaluate(row =>
        row.previousElementSibling.querySelector('.group-toggle span').textContent);
      assert.equal(projectOf,'桌面主项目');
      const toggle = freshList.getByRole('button',{name:'项目',exact:true});
      await toggle.click(); assert.equal(await freshList.locator('#chats .group-toggle').count(),0);
      await toggle.click();
    }
    await freshList.locator('#chats').getByRole('button',{name:'桌面主项目的工作区操作'}).click();
    await freshList.getByRole('button',{name:'浏览工作区文件'}).click();
    await freshList.getByRole('button',{name:'工作台验收.txt'}).waitFor();
    await freshList.locator('#sheet-close').click();
    assert.ok(await freshList.locator('#model-chip').isVisible());
    // A paired browser opens the very same project tree and composer for this host.
    const pairedTarget = new URLSearchParams({registration:h.slot,computer:h.store.hostId,label:h.label,mode:'paired'});
    await dashboard.goto(directoryOrigin+'/admin/chat#'+pairedTarget);
    await dashboard.waitForURL('**/m/');
    await dashboard.locator('#chats').getByText('尚无会话的项目').waitFor();
    const groups = page => page.locator('#chats .group-toggle span').allTextContents();
    assert.deepEqual(await groups(freshList),await groups(dashboard));
    const entry = page => page.locator('script[type=module]').getAttribute('src');
    assert.equal(await entry(freshList),await entry(dashboard));
    await dashboard.goto(directoryOrigin+'/admin');
    await freshList.locator('body[data-docked] #drawer').waitFor();
    const expected = h === home ? 'DSH' : 'Codex';
    assert.equal(await freshList.locator('body').getAttribute('data-engine'),h === home ? 'dsh' : 'codex');
    assert.equal(await freshList.locator('#drawer [data-mobile-name]').textContent(),expected+' Mobile');
    await freshList.locator('#text').fill('免扫码验收'); await freshList.locator('#send').click();
    await freshList.locator('#messages').getByText(h.label+' 已收到 免扫码验收',{exact:true}).waitFor();
    const item = (role, data) => h.messages.push({role,seq:h.messages.length+1,turnId:'layout-turn',...data});
    item('user',{text:'整理今天的项目进展'});
    item('thinking',{text:'核对工作区已有的记录。'});
    item('tool',{name:'读取项目记录',commandKind:'read',callId:'layout-read',phase:'end',brief:'docs/progress.md'});
    item('assistant',{text:'### 项目进展\n\n已整理两个工作区的记录。\n\n| 工作区 | 状态 |\n| --- | --- |\n| 移动端 | 已完成 |\n| 桌面端 | 验证中 |\n\n~~~js\nconst status = "ready";\n~~~'});
    const log = freshList.locator('#messages');
    await log.locator('.md-code-block').waitFor(); assert.equal(await log.locator('table').count(),1);
    const run = log.locator(h === home ? '.run' : '.codex-work');
    await run.locator('summary').first().click();
    await run.getByText(h === home ? '思考过程' : '核对工作区已有的记录。',{exact:true}).waitFor();
    await run.locator('summary').first().click();
    const viewport = async (width,height,docked) => {
      await freshList.setViewportSize({width,height});
      await freshList.waitForFunction(want=>document.body.hasAttribute('data-docked')===want,docked);
      if (docked) await freshList.waitForFunction(()=>{
        const drawer = document.querySelector('#drawer').getBoundingClientRect();
        return Math.abs(document.querySelector('#chat').getBoundingClientRect().left - drawer.right) < 2;
      });
      const el = id=>freshList.locator('#'+id);
      const chat = await el('chat').boundingBox(), compose = await el('composer').boundingBox();
      assert.ok(compose.y+compose.height<=height+1 && compose.y>=0 && compose.x>=chat.x);
      assert.ok(await freshList.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if (docked) {
        const sidebar = await el('drawer').boundingBox();
        assert.ok(Math.abs(chat.x-sidebar.width)<2 && compose.width<=816 && compose.width>420, JSON.stringify({width,height,sidebar,chat,compose}));
      } else {
        assert.equal(await el('drawer').isVisible(),false); await el('menu').click();
        assert.ok(await el('drawer').evaluate(d=>d.matches(':modal')));
        await el('drawer').getByRole('button',{name:h.sessions[0].title,exact:true}).click();
        await el('drawer').waitFor({state:'hidden'});
        await freshList.waitForFunction(()=>Math.abs(document.querySelector('#chat').getBoundingClientRect().left)<1);
      }
      if (process.env.REPLICA_CHAT_PREVIEW && h===office) {
        await freshList.screenshot({path:process.env.REPLICA_CHAT_PREVIEW+'-'+width+'.png',animations:'disabled'});
      }
    };
    await freshList.locator('#text').fill('旋转时的草稿');
    for (const size of [[1440,900,true],[820,1180,false],[390,844,false],[1024,768,true]]) await viewport(...size);
    assert.equal(await freshList.locator('#text').inputValue(),'旋转时的草稿');
    await freshList.locator('#text').fill('');
    await freshList.locator('#find-toggle').click(); await freshList.locator('#find').fill('不存在的标题');
    await freshList.locator('#chats').getByText('没有匹配的对话').waitFor();
    await freshList.locator('#find-toggle').click();
    await freshList.locator('[data-tab="archived"]').click();
    await freshList.locator('#chats').getByText('还没有归档的会话').waitFor();
    await freshList.locator('[data-tab="work"]').click();
    h.liveFrames.push({type:'working',busy:true},{type:'delta',text:'第一段'});
    await freshList.locator('#draft-body').getByText('第一段',{exact:true}).waitFor();
    await freshList.locator('#stop').waitFor();
    h.liveFrames.push({type:'delta',text:'，第二段'});
    await freshList.locator('#draft-body').getByText('第一段，第二段',{exact:true}).waitFor();
    h.liveFrames.length=0;
    await freshList.locator('#new').click();
    const photoPath = new URL('../public/icon-192.png',import.meta.url).pathname;
    await freshList.locator('#image').setInputFiles(photoPath);
    await freshList.locator('#pending img').waitFor();
    assert.ok(await freshList.locator('#send').isEnabled());
    await freshList.locator('#pending button').click();
    assert.ok(await freshList.locator('#send').isDisabled());
    await freshList.locator('#image').setInputFiles(photoPath); await freshList.locator('#pending img').waitFor();
    await freshList.locator('#text').fill('网页新会话');
    await freshList.locator('#text').press('Enter');
    await log.getByText(h.label+' 已收到 网页新会话',{exact:true}).waitFor();
    assert.equal(await freshList.locator('#drawer').evaluate(d=>d.open),true);
    assert.equal(h.receivedPhotos.at(-1)?.mediaType,'image/jpeg');
    assert.equal(await freshList.locator('#pending img').count(),0);
    assert.equal(h.store.devices().length,deviceCount);
    assert.equal(await freshList.evaluate(async()=>{
      const {listComputers}=await import('/m/paired-computers.js'),{openMobileDb}=await import('/m/outbox.js');
      const db=await openMobileDb();
      const keys=await new Promise((ok,no)=>{const op=db.transaction('device').objectStore('device').getAllKeys();op.onsuccess=()=>ok(op.result);op.onerror=()=>no(op.error);});
      if (keys.some(key=>String(key).includes('github-admin-chat') || String(key).startsWith('history:'))) throw new Error('Administrator data persisted in device storage');
      return (await listComputers(db)).length;
    }),0);
    await setAccess(h,false);
    await freshList.locator('#composer').waitFor({state:'hidden',timeout:35000});
    assert.equal(await freshList.locator('#messages > *').count(),0);
  }
  // Opening a second bookmarked service in the same tab changes only its fragment.
  // The previous service must be cleared before that tab accepts another message.
  for (const h of hosts) await setAccess(h,true);
  for (const h of hosts) {
    const target = new URLSearchParams({registration:h.slot, computer:h.store.hostId, label:h.label});
    await freshList.goto(directoryOrigin+'/admin/conversation#'+target);
    await freshList.locator('#chats').getByRole('button',{name:h.sessions[0].title,exact:true}).click();
    await freshList.getByRole('heading',{name:h.sessions[0].title}).waitFor();
    assert.equal(await freshList.locator('#device-label').textContent(),h.label);
  }
  await fresh.close();
  await dashboard.locator('#logout').click(); await dashboard.getByRole('link',{name:'使用 GitHub 登录'}).waitFor();
  assert.equal(await dashboard.locator('.row').count(),0);
  await adminContext.close();
  console.log('PASS '+engine+' shared mobile controller, identical paired/admin workspace groups, scoped file browsing and mobile composer for DSH/Codex: responsive navigation, draft across rotation, Markdown, activity, streamed text, new conversation.');
  console.log('PASS '+engine+' central admin, pending admission, historical and live unidentified registrations, offline paired identity shared across browsers, rename, responsive layout, logout.');
  console.log('PASS '+engine+' registry row, keyboard, blank area, wrong code preserved, first pairing, switch between same-name gateways and read encrypted replies.');
  console.log('PASS '+engine+' signed-in fresh browser opens both services, sends, reads replies and loses access on local revocation, with zero new device pairings.');
  console.log('PASS '+engine+' admin link and legacy bookmark wait through a tunnel outage and open the same approved workspace on automatic or manual retry.');
  console.log('PASS '+engine+' paired phone, separate read-only browser, single-use link, heartbeat/stop/restart, roster removal and revocation.');
} finally {
  await browser.close();
  verifier.closeAllConnections(); await new Promise(ok=>verifier.close(ok));
  for(const {gateway,server} of hosts) { gateway.close(); server.closeAllConnections(); await new Promise(ok=>server.close(ok)); }
  await rm(root,{recursive:true,force:true});
}
