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
    console.log(browserName+' Codex kept native order, adjacent tool groups, elapsed duration, interrupted turns and per-chat disclosure choices.');
  } finally {await browser.close();}
},{respond:async()=>{
  if (hold) await hold.promise;
  if(requested) return {text:'备注已读。'};
  requested=true;
  return {thinking:'正在查看测试备注。',tool:'present',args:{files:[{path:'note.txt'}]}};
}});
