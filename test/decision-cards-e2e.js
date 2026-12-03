// Real DeepSeek host, encrypted phone client and browser; the model stays on loopback.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withPhoneHost, until } from './phone-host-fixture.js';

const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'webkit';
await withPhoneHost(async ({client, store, base, a, root}) => {
  const chat = await client.newSession(a);
  await client.send(chat.id, '开始验收选择卡', crypto.randomUUID());
  const browser = await pw[engine].launch(engine === 'chromium' && process.env.REPLICA_BROWSER_PATH
    ? {executablePath:process.env.REPLICA_BROWSER_PATH} : {});
  try {
    const ctx = await browser.newContext({...pw.devices['iPhone 13'], defaultBrowserType:undefined});
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '/m/');
    await page.locator('#code').fill(store.invite()); await page.locator('#connect').tap();
    await page.locator('#messages .user').getByText('开始验收选择卡', {exact:true}).waitFor();
    if (await page.locator('#drawer').evaluate(el => el.open)) await page.locator('#close').tap();
    await client.questions(chat.id);
    await client.send(chat.id, 'fixture-ask', crypto.randomUUID());
    const card = page.locator('#questions .decision-card');
    const send = card.getByRole('button', {name:'提交回答'});
    await card.getByText('选择颜色', {exact:true}).waitFor();
    assert.equal(await send.isDisabled(), true);
    await card.getByLabel('蓝', {exact:true}).check();
    const boxes = card.getByRole('checkbox');
    await card.getByLabel('甲', {exact:true}).check(); await card.getByLabel('乙', {exact:true}).check();
    await card.locator('fieldset').last().getByRole('textbox').fill('往返测试');
    await card.getByRole('button', {name:'收起问题'}).tap();
    assert.equal(await boxes.first().isVisible(), false);
    await card.getByRole('button', {name:'展开问题'}).tap();
    await page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/question/list') && r.ok());
    assert.equal(await card.getByLabel('乙', {exact:true}).isChecked(), true);
    await send.tap(); await card.waitFor({state:'hidden'});
    await until(async () => !(await client.questions(chat.id)).items.length, 'native question resolved');

    await client.approvals(chat.id);
    await client.send(chat.id,'fixture-phone-approval',crypto.randomUUID());
    const approve = page.locator('#approval .decision-card'), confirm = approve.getByRole('button',{name:'确认选择'});
    await approve.getByText('读取隔离测试文件').waitFor();
    assert.equal(await confirm.isDisabled(),true);
    assert.equal(await approve.getByLabel('本会话允许').count(),0);
    await approve.getByLabel('拒绝', {exact:true}).check();
    await page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/approval/list') && r.ok());
    assert.equal(await approve.getByLabel('拒绝', {exact:true}).isChecked(),true);
    if (process.env.REPLICA_PREVIEW_DIR) {
      await approve.screenshot({path:join(process.env.REPLICA_PREVIEW_DIR,'approval-'+engine+'.png'),animations:'disabled',scale:'css'});
    }
    await confirm.tap(); await approve.waitFor({state:'hidden'});
    await until(async()=> (await readFile(join(root,'fixture-verdict'),'utf8').catch(()=>''))==='rejected', 'native refusal');

    // The old gateway format must not turn ordinary Markdown (or old questions)
    // into an actionable question or change an unrelated chat draft.
    const transcript = await page.evaluate(async () => {
      const {questionRecord} = await import('/m/interactions.js');
      const body = document.createElement('div'), inserted = [];
      const legacy = {itemId:'call_screenshot',persistent:true,text:'要检查哪一项？\n- 第一项\n- 第二项'};
      if (questionRecord(body,{...legacy,persistent:false},s=>inserted.push(s))) throw Error('plain Markdown treated as a question');
      if (!questionRecord(body,legacy,s=>inserted.push(s))) throw Error('older host question was not recognized');
      body.querySelectorAll('.decision-record-option')[1].click();
      const oldSubmit = body.querySelector('form, button[type="submit"]') !== null;
      const q = {title:'第一题', options:['<img src=x>']};
      questionRecord(body,{questionRecord:[q,{title:'第二题',options:[]}]},null);
      return {inserted,oldSubmit,controls:body.querySelectorAll('button').length,markup:!!body.querySelector('img'),headings:body.querySelectorAll('h3').length};
    });
    assert.deepEqual(transcript,{inserted:[],oldSubmit:false,controls:0,markup:false,headings:2});
    const activeAnswers=await page.evaluate(async()=>{
      const {questionCards}=await import('/m/interactions.js');
      const box=document.createElement('section'); document.body.append(box);
      const dialog=document.querySelector('#plan-review').cloneNode(true);
      const replies=[], manager=questionCards(box,async(id,answers)=>{replies.push(answers[0]);},dialog);
      const q={id:'choice',question:'选择颜色',options:[{label:'绿'}],intent:{kind:'codex-async'}};
      for(const mode of ['option','custom','skip']){
        manager.show([{id:'async/'+mode,questions:[q]}]);
        const radio=box.querySelector('input[type=radio]'), custom=box.querySelector('textarea'), send=box.querySelector('[type=submit]');
        if(!send.disabled)throw Error('blank reply enabled');
        radio.click();
        if(send.disabled || replies.length!==['option','custom','skip'].indexOf(mode))throw Error('choice '+mode+', checked='+radio.checked+', send disabled='+send.disabled+', submissions='+replies.length);
        if(mode==='custom'){custom.value='自己写';custom.dispatchEvent(new Event('input',{bubbles:true}));if(radio.checked)throw Error('selection persisted');}
        if(mode==='skip') box.querySelector('.decision-secondary').click();
        else box.querySelector('form').dispatchEvent(new Event('submit',{cancelable:true}));
        await Promise.resolve(); manager.show([]);
        if(!box.hidden || box.children.length)throw Error('question did not close');
      }
      box.remove(); return replies;
    });
    assert.deepEqual(activeAnswers,[{id:'choice',selected:['绿']},{id:'choice',selected:[],custom:'自己写'},{id:'choice',selected:[]}]);
    assert.deepEqual(errors, []);
    console.log(engine + ': DeepSeek single/multiple/free answers and native refusal passed; Codex choices, free text, skip and inert historical questions passed.');
  } finally { await browser.close(); }
}, {marketService:false});
