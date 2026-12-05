import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { until, withPhoneHost } from './phone-host-fixture.js';

const browserName=process.env.REPLICA_BROWSER_ENGINE || 'webkit';
const pw=await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
let requested=false, hold;
await withPhoneHost(async({base, client, store, a})=>{
  await writeFile(join(a,'note.txt'),'DeepSeek fold fixture');
  const chat=await client.newSession(a,crypto.randomUUID());
  await client.send(chat.id,'查看项目备注',crypto.randomUUID());
  await until(async()=>{
    const h=await client.messages(chat.id);
    return !h.busy && h.messages.some(m=>m.text==='备注已读。') && h.messages.some(m=>m.role==='thinking');
  },'DeepSeek native reasoning and tool history');
  const browser=await pw[browserName].launch({...(process.env.REPLICA_BROWSER_PATH && browserName==='chromium'?{executablePath:process.env.REPLICA_BROWSER_PATH}:{})});
  try {
    const ctx=await browser.newContext({...pw.devices['iPhone 13'],viewport:{width:375,height:812},locale:'zh-CN'});
    const page=await ctx.newPage();
    await page.goto(base+'/m/#pair='+store.invite());
    await page.locator('#menu').tap();await page.locator('[data-chat="'+chat.id+'"] .chat-main').first().tap();
    const run=page.locator('details.run').first();
    await run.waitFor();
    assert.equal(await run.evaluate(el=>el.open),false);
    assert.match(await run.locator(':scope > summary').textContent(),/执行了.*步骤.*含思考/);
    await run.locator(':scope > summary').tap();
    await run.locator('.think summary').getByText('思考过程',{exact:true}).tap();
    await run.getByText('正在查看测试备注。',{exact:true}).waitFor();
    await run.locator('.step-head').first().tap();
    await run.locator('.step-detail').first().waitFor();
    assert.equal(await page.locator('.codex-work').count(),0);
    await page.locator('.assistant .md').getByText('备注已读。',{exact:true}).waitFor();
    hold=Promise.withResolvers();
    try {
      await client.send(chat.id,'验证中途打开计时',crypto.randomUUID());
      await until(async()=> (await client.messages(chat.id)).busy, 'native turn began');
      await new Promise(r=>setTimeout(r,2100));
      await page.reload();
      const clock=page.locator('#deepseek-running');
      await clock.waitFor({state:'visible'});
      await until(async()=> /用时 [2-9] 秒/.test(await clock.innerText()),'snapshot retains the original turn time');
      const at=await clock.innerText();
      await until(async()=>(await clock.innerText())!==at,'running clock ticks while the model is quiet');
      hold.resolve(); await clock.waitFor({state:'hidden'});
    } finally { hold.resolve();hold=undefined; }
    console.log(browserName+' DeepSeek preserved the original folded steps, nested thinking, tool details and final reply.');
    // A 0.4.3 gateway only includes the answer in its mobile row. The original
    // input preview is keyed by the native item and can arrive after switching chats.
    const quotes = await page.evaluate(async () => {
      const {legacyQuestionQuotes,messageBubble,renderQuestionReply} = await import('/m/chat-content.js');
      const root = document.createElement('section');
      root.style.cssText='position:fixed;inset:0;overflow:auto;background:white;z-index:100';
      document.body.append(root);
      const row = itemId => ({role:'user',itemId,turnId:'turn',text:'相同的答案'});
      const original = id => '<send_user_message_question_reply>'+JSON.stringify([
        {questionItemId:id,question:'原题 <b>'+id+'</b>',answer:row(id).text},
      ])+'</send_user_message_question_reply>';
      const calls=[], pending=new Map();
      const view = legacyQuestionQuotes(root,async ({itemId})=>{
        calls.push(itemId);
        if (itemId==='pending') await new Promise(resolve=>pending.set(itemId,resolve));
        return {text:itemId==='plain' ? row(itemId).text : original(itemId)};
      });
      function watch(id) {
        const m=row(id), bubble=messageBubble(m,'codex'); root.append(bubble);
        view.watch(bubble,m,answers=>renderQuestionReply(bubble,answers));
        return bubble;
      }
      async function waitFor(read) {
        for(let n=0;n<100;n++) {
          if(read()) return;
          await new Promise(resolve=>setTimeout(resolve,25));
        }
        throw Error('legacy quote did not settle');
      }
      try {
        const plain=watch('plain'), a=watch('a'), b=watch('b');
        await waitFor(()=>a.querySelector('blockquote') && b.querySelector('blockquote'));
        view.reset();
        const again=watch('a'), late=watch('pending');
        await waitFor(()=>pending.has('pending'));
        view.close(); pending.get('pending')(); await new Promise(resolve=>setTimeout(resolve,25));
        const deepseek=messageBubble({...row('deepseek'),questionAnswers:[{question:'原题',answer:'不应出现在深度求索'}]},'deepseek');
        return {calls,questions:[a,b,again].map(el=>el.querySelector('blockquote').textContent),
          answers:[a,b].map(el=>el.querySelector('p').textContent),
          ordinary:plain.textContent,plainQuoted:!!plain.querySelector('blockquote'),
          markup:!!root.querySelector('blockquote b'),stale:!!late.querySelector('blockquote'),deepseek:deepseek.textContent};
      } finally { view.close(); root.remove(); }
    });
    assert.deepEqual(quotes,{calls:['plain','a','b','pending'],questions:['原题 <b>a</b>','原题 <b>b</b>','原题 <b>a</b>'],
      answers:['相同的答案','相同的答案'],ordinary:'相同的答案',plainQuoted:false,markup:false,stale:false,deepseek:'相同的答案'});
    const result=await page.evaluate(async()=>{
      const {codexTranscript}=await import('/m/codex-transcript.js');
      const list=document.createElement('section');document.body.append(list);
      const text=(el,s)=>{el.textContent=s;};
      const view=codexTranscript(list,{markdown:{render:text},renderComment:(el,m)=>text(el,m.text),reading(){},inspectCommand(){},showChildren(){}});
      const id='native-turn', final={turnId:id,itemId:'final',role:'assistant',text:'最终回复'};
      const row=(role,itemId,body)=>({turnId:id,role,itemId,...body});
      const rows=[row('user','u',{text:'原消息'}),row('thinking','r',{text:'**先核对目录**\n\n查看项目文件。'}),
        row('assistant','c',{phase:'commentary',text:'正在核对。'}),row('tool','a',{phase:'end',name:'列出项目'}),
        row('tool','b',{phase:'end',name:'列出项目'}),row('assistant','c2',{phase:'commentary',text:'已经列完。'}),
        row('tool','d',{phase:'end',name:'列出项目'}),final];
      function draw(messages) {
        list.replaceChildren();view.resetRows();
        for (const m of messages) if(!view.add(m)) {const el=document.createElement('p');el.textContent=m.text;list.append(el);}
      }
      view.select('home');view.update([{id,status:'inProgress',startedAt:10000}],id);
      draw(rows.slice(0,-1));
      const active=list.querySelector('.codex-work').open && list.querySelector('.codex-work').dataset.mode==='live';
      view.draft('答','final_answer',id);
      const foldedAtFirstDelta=!list.querySelector('.codex-work').open;
      view.update([{id,status:'completed',startedAt:10000,completedAt:120000,durationMs:110000}],null);
      draw(rows.slice(2));
      const work=list.querySelector('.codex-work');work.firstElementChild.click();
      draw(rows);
      const full=list.querySelector('.codex-work'), batch=full.querySelector('.codex-batch');
      const kept=full.open, ordering=[...full.querySelectorAll('[data-codex-item]')].map(el=>el.dataset.codexItem);
      batch.firstElementChild.click();full.querySelector('.codex-thought summary').click();draw(rows);
      const remembered=list.querySelector('.codex-batch').open && list.querySelector('.codex-thought').open;
      const caption=full.firstElementChild.textContent, grouped=batch.lastElementChild.childElementCount;
      view.select('other');draw(rows);
      const isolated=!list.querySelector('.codex-work').open;
      view.update([{id,status:'interrupted',durationMs:4000}],null);draw(rows.slice(0,-1));
      const stop=list.querySelector('.codex-work');
      const stopped=stop.open && stop.firstElementChild.textContent==='你已停止，已用时 4 秒';
      list.remove();
      return {active,foldedAtFirstDelta,kept,remembered,isolated,stopped,caption,grouped,ordering};
    });
    assert.deepEqual(result,{active:true,foldedAtFirstDelta:true,kept:true,remembered:true,isolated:true,stopped:true,
      caption:'用时 1 分 50 秒',grouped:2,ordering:['r','c','a','b','c2','d']});
    for (const mobile of [true,false]) {
      const screen=await browser.newPage(mobile ? {...pw.devices['iPhone 13'],viewport:{width:375,height:812}} : {viewport:{width:1280,height:820}});
      try { await checkActivity(screen,base,mobile); } finally { await screen.close(); }
    }
    console.log(browserName+' Codex showed one activity heading with ordered live commands on phone and desktop, retaining disclosure choices across history updates.');
  } finally {await browser.close();}
},{respond:async()=>{
  if (hold) await hold.promise;
  if(requested) return {text:'备注已读。'};
  requested=true;
  return {thinking:'正在查看测试备注。',tool:'present',args:{files:[{path:'note.txt'}]}};
}});

async function checkActivity(page,base,mobile) {
  await page.route('**/activity-fixture',route=>route.fulfill({contentType:'text/html',
    body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/m/style.css"><main id="activity"></main>'}));
  await page.goto(base+'/activity-fixture');
  await page.evaluate(async()=>{
    const {codexTranscript}=await import('/m/codex-transcript.js');
    const list=document.querySelector('#activity'), turnId='t';
    const view=codexTranscript(list,{markdown:{render:(el,text)=>{el.textContent=text;}},
      renderComment:(el,m)=>{el.textContent=m.text;},reading(){},inspectCommand:id=>{list.dataset.inspected=id;}});
    const msg=(role,itemId,body)=>({turnId,role,itemId,...body});
    const command=(id,body)=>msg('tool',id,{name:'运行命令',phase:'end',callId:id,commandKind:'command',...body});
    const live=command('live',{commandPreview:'Get-Location',brief:'Get-Location\nline 1',phase:'start'});
    const history=[msg('assistant','c',{text:'我会先核对表结构。',phase:'commentary'}),
      command('git',{brief:"/bin/zsh -lc 'git status --short --branch'"}),
      command('rg',{brief:'rg --files\nNOTES.md',commandKind:'listFiles',commandLabel:'.'}),
      command('failed',{brief:'"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command "rg -n missing"\n退出码 1',isError:true}),
      msg('thinking','r1',{text:'**Preparing settings**\n\n正在查看配置。'}),
      command('long',{commandPreview:'rg --files ' + ' --glob "*.md"'.repeat(80)}),
      msg('thinking','r2',{text:'**Validating row scope**'}),live];
    view.select('computer/session');view.update([{id:turnId,status:'inProgress'}],turnId);
    const draw=()=>{list.replaceChildren();view.resetRows();history.forEach(m=>view.add(m));};
    draw();
    window.activityFixture={
      stream() {
        Object.assign(live,{brief:'Get-Location\nline 1\nline 2'});
        view.add(live);
        view.thinking({turnId,itemId:'r3',text:'**Checking '});
        view.thinking({turnId,itemId:'r3',text:'results**'});
        history.push(msg('thinking','r3',{text:'**Checking results**'}));
        view.add(history.at(-1));
      },
      rebuild() {
        history.splice(1,0,command('older',{commandPreview:'git log -1'}));
        draw();
      },
      next() {
        view.draft('下一段。','commentary',turnId);
        view.add(msg('assistant','c2',{text:'下一段。',phase:'commentary'}));
        view.add(command('next',{commandPreview:'git diff'}));
        view.add(msg('thinking','r4',{text:'**Checking diff**'}));
      }
    };
  });
  const batch=page.locator('.codex-batch').first(), head=batch.locator(':scope > summary');
  assert.equal(await page.locator('.codex-work-body > *').count(),2);
  assert.equal(await head.innerText(),'Validating row scope');
  assert.equal(await batch.evaluate(el=>el.open),false);
  assert.equal(await batch.locator('.codex-tool summary:visible').count(),0);
  if (mobile) await head.tap(); else {await head.focus();await head.press('Enter');}
  const commands=batch.locator('.codex-tool summary');
  const labels=await commands.allInnerTexts();
  assert.deepEqual(labels.slice(0,3),['git status --short --branch','rg --files','命令执行失败（rg -n missing）']);
  assert.match(labels[3],/^rg --files\s+--glob/);
  assert.deepEqual(labels.slice(4),['正在运行 Get-Location']);
  const fits=await commands.nth(3).evaluate(el=>{
    const label=el.querySelector('.codex-label');
    return getComputedStyle(el.parentElement).borderTopWidth==='0px' && label.scrollWidth>label.clientWidth &&
      el.getBoundingClientRect().right<=innerWidth && getComputedStyle(el.closest('.codex-batch-body')).borderInlineStartWidth==='1px';
  });
  assert.ok(fits,'long commands stay on one indented line without horizontal overflow or separators');
  await commands.nth(2).click();
  await batch.locator('[data-member=failed]').getByRole('button',{name:'完整参数与结果'}).click();
  assert.equal(await page.locator('#activity').getAttribute('data-inspected'),'failed');
  await commands.nth(4).click();
  await page.evaluate(()=>window.activityFixture.stream());
  assert.equal(await head.innerText(),'Checking results');
  assert.equal(await batch.locator('[data-member=live] .codex-output').innerText(),'Get-Location\nline 1\nline 2');
  assert.equal(await batch.locator('[data-codex-item=r3]').count(),1);
  await page.evaluate(()=>window.activityFixture.rebuild());
  assert.equal(await batch.evaluate(el=>el.open),true);
  assert.equal(await batch.locator('.codex-tool summary').first().innerText(),'git log -1');
  assert.equal(await batch.locator('[data-member=live]').evaluate(el=>el.open),true);
  await head.click();
  await page.evaluate(()=>window.activityFixture.next());
  assert.deepEqual(await page.locator('.codex-batch > summary').allInnerTexts(),['Checking results','Checking diff']);
  assert.deepEqual(await page.locator('.codex-batch').evaluateAll(nodes=>nodes.map(el=>el.open)),[false,false]);
}
