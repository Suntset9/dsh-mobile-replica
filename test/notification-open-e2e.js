// Real isolated host and paired browser. Simulate the OS launch URL and the older worker's click receipt.
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {withPhoneHost, until} from './phone-host-fixture.js';
import release from '../package.json' with { type: 'json' };

const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
await withPhoneHost(async ({client,store,base:upstream,a}) => {
  async function chat(label) {
    const {id} = await client.newSession(a);
    await client.send(id, label, crypto.randomUUID());
    await until(async () => (await client.messages(id)).messages.some(m=>m.role==='assistant'), label);
    await client.rename(id,label);
    return id;
  }
  const old = await chat('之前打开的会话');
  const browser = await pw[engine].launch({headless:true,...(engine==='chromium'?{executablePath:process.env.REPLICA_BROWSER_PATH}:{})});
  let offline=false;
  const relay=http.createServer((req,res)=>{
    if (offline) { res.writeHead(503).end(); return; }
    const out=http.request(new URL(req.url,upstream),{method:req.method,headers:req.headers},source=>{
      res.writeHead(source.statusCode,source.headers); source.pipe(res);
    });
    out.on('error',()=>res.destroy()); res.on('close',()=>out.destroy()); req.pipe(out);
  });
  relay.listen(0,'127.0.0.1'); await once(relay,'listening');
  const base='http://127.0.0.1:'+relay.address().port;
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
    const shellVersion = release.mobileShellVersion || release.version;
    assert.equal(await page.locator('#sheet-title').textContent(), '功能自检 · 网关 ' + release.version + ' · 手机页面 ' + shellVersion);
    assert.equal(await page.getByRole('button', { name: /后台通知版本/ }).locator('em').textContent(), shellVersion);
    await page.goto(base+'/m/');
    await selected('之前打开的会话');
    // If iOS restores its start URL with neither link nor click, an explicit recovery action
    // can select the shown notification. Ordinary launches keep their last conversation.
    await page.evaluate(async id=>{
      const cache=await caches.open('replica-notification-shown');
      await cache.put('/m/notification-shown/fixture',Response.json({sessionId:id,review:true,at:Date.now()}));
    },target);
    await page.reload(); await selected('之前打开的会话');
    await page.getByRole('button',{name:/打开计划评审/}).tap();
    await selected('通知要打开的会话');
    const connected = () => page.waitForFunction(()=>document.getElementById('dot').classList.contains('live'));
    await connected();
    offline=true;
    await page.goto(base+'/m/open/'+old); await selected('之前打开的会话');
    assert.equal(new URL(page.url()).pathname,'/m/');
    offline=false;
    await connected();
    await client.call('command/run',{session:target,line:'/plan'});
    await client.questions(target);
    await client.send(target,'fixture-long-review',crypto.randomUUID());
    await until(async()=>(await client.questions(target)).items.length,'真实宿主评审卡');
    // iOS may retain focus in the previous conversation's composer while foregrounding the app.
    await page.locator('#text').fill('保留原对话草稿');
    await page.locator('#text').focus();
    await page.evaluate(id=>navigator.serviceWorker.dispatchEvent(new MessageEvent('message',{data:{kind:'push-open',sessionId:id}})),target);
    const sheet=page.locator('#plan-review[open]'), body=sheet.locator('.review-body');
    await sheet.waitFor();
    const submit=sheet.getByRole('button',{name:'提交评审'});
    assert.equal(await submit.isDisabled(),true, 'a plan requires an explicit choice');
    await sheet.getByText('批准计划',{exact:true}).tap();
    const hittable=()=>submit.evaluate(el=>{
      const r=el.getBoundingClientRect();
      return r.height >= 44 && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    });
    for (const [width,height] of [[390,844],[320,568],[667,375]]) {
      await page.setViewportSize({width,height});
      await until(hittable,'提交评审可直接点按 '+width+'x'+height);
    }
    await page.setViewportSize({width:390,height:844});
    await body.evaluate(el=>{el.scrollTop=180;});
    const polled=r=>new URL(r.url()).pathname.endsWith('/question/list')&&r.ok();
    await page.waitForResponse(polled);
    await page.waitForResponse(polled);
    assert.equal(await body.evaluate(el=>el.scrollTop),180);
    assert.equal(await submit.isEnabled(),true);
    await sheet.getByRole('button',{name:'稍后处理'}).tap();
    await page.getByRole('button',{name:'查看待评审计划'}).tap();
    assert.equal(await sheet.getByRole('radio',{name:'批准计划'}).isChecked(),true);
    assert.ok(await hittable()); await submit.tap();
    await sheet.waitFor({state:'hidden'});
    await until(async()=>(await client.messages(target)).messages.some(m=>m.role==='tool'&&/approved/i.test(m.brief||'')),'原生 DSH 收到批准');
    assert.deepEqual(errors,[]);
    console.log(engine+' 冷启动会话、旧窗口接力、离线通知地址、手动恢复、跨轮询保留滚动与选择、三种屏幕尺寸提交原生评审通过');
  } finally { await browser.close(); const closed=once(relay,'close'); relay.close(); relay.closeAllConnections(); await closed; }
},{respond(request) {
  const last=request.messages.at(-1);
  if (last?.role==='user' && JSON.stringify(last.content).includes('fixture-long-review') &&
      !JSON.stringify(last.content).includes('tool_result')) {
    return {tool:'exit_plan_mode',args:{plan:'# 锁屏评审\n\n'+Array.from({length:36},(_,i)=>'第 '+(i+1)+' 项需要阅读的计划。').join('\n\n')}};
  }
  return {text:'本地模型已完成'};
}});
