// Run this isolated phone interaction suite with Chromium or REPLICA_BROWSER_ENGINE=webkit.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { withPhoneHost, until } from './phone-host-fixture.js';

const browsers = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
const snippet = '  echo \'<tag> & "中文"\'\n\tprintf hello\n\n# ' + 'x'.repeat(180) + '  \n';
const otherSnippet = '  sample <value>  ';
const longAnswer = Array.from({ length: 16 }, (_, i) => '### 项目 ' + (i + 1) + '\n\n核对手机上这段内容的显示位置。').join('\n\n')
  + '\n\n~~~~bash\n' + snippet + '\n~~~~\n\n~~~text\n' + otherSnippet + '\n~~~\n\n|工作区|当前进度|\n|---|---|\n|项目 A|检查完成|';
let resumeModel;
const held = new Promise(resolve => { resumeModel = resolve; });
let finishStream;
const heldStream = new Promise(resolve => { finishStream = resolve; });
const firstChunk = '  printf "<preview> & stream"';
async function* streamCode() {
  yield '历史内容。'.repeat(4100) + '\n\n~~~bash\n' + firstChunk;
  await heldStream;
  yield '\n  echo done\n~~~';
}
async function respond(body) {
  const last = JSON.stringify(body.messages.at(-1));
  if (last.includes('保持运行')) await held;
  if (last.includes('流式复制测试')) return {chunks:streamCode()};
  return { text: last.includes('长历史') ? longAnswer : '这条消息已经收到。' };
}

await withPhoneHost(async ({ base, client, store, a, b }) => {
  const session = (await client.newSession(a)).id;
  await client.send(session, '长历史', crypto.randomUUID());
  await until(async () => (await client.messages(session)).messages.some(m => m.text === longAnswer), 'long reply');
  await client.rename(session, '阅读与回看');
  const browser = await browsers[engine].launch({ headless: true, ...(engine === 'chromium' ? { executablePath: process.env.REPLICA_BROWSER_PATH } : {}) });
  const context = await browser.newContext({ ...browsers.devices['iPhone 13'], defaultBrowserType: undefined,
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, colorScheme: 'light', reducedMotion: 'reduce' });
  try {
    // Home-screen mode is a UA flag. Exercise its gesture thresholds separately from real touch hardware.
    await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true, configurable: true }));
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const el = id => page.locator('#' + id);
    const option = label => el('sheet-list').getByRole('button', { name: label, exact: true });
    await page.goto(base + '/m/');
    await el('code').fill(store.invite()); await el('connect').click();
    await page.getByText('项目 16', { exact: true }).waitFor({ state: 'attached' });
    assert.ok(await el('send').isDisabled());
    const distance = () => el('thread').evaluate(v => v.scrollHeight - v.clientHeight - v.scrollTop);
    await until(async () => await distance() < 4, 'initially at latest');
    assert.equal(await el('latest').isVisible(), false);

    async function swipe(surface, from, to) {
      await el(surface).evaluate((node, [start, end]) => {
        for (const [type, x] of [['touchstart', start], ['touchend', end]]) {
          const event = new Event(type, { bubbles: true });
          const point = { clientX: x, clientY: 230 };
          Object.defineProperties(event, { touches: { value: type === 'touchstart' ? [point] : [] }, changedTouches: { value: [point] } });
          node.dispatchEvent(event);
        }
      }, [from, to]);
    }
    await swipe('thread', 24, 40); assert.equal(await el('drawer').isVisible(), false);
    await swipe('thread', 24, 150); await el('drawer').waitFor();
    const drawerRight = await el('drawer').evaluate(node => node.getBoundingClientRect().right);
    await swipe('drawer', drawerRight - 24, drawerRight - 145); await el('drawer').waitFor({ state: 'hidden' });
    for (const width of [320, 390, 820]) {
      await page.setViewportSize({ width, height: 844 });
      await el('menu').click(); await el('drawer').waitFor();
      const panel = await el('drawer').boundingBox();
      const right = panel.x + panel.width;
      assert.ok(width - right >= 44, '手机和竖屏平板均留有可点遮罩');
      const blankY = Math.round(panel.height * 0.72);
      await page.touchscreen.tap(right - 12, blankY);
      assert.ok(await el('drawer').isVisible(), '侧栏内部空白不关闭');
      await page.mouse.move(right - 12, blankY); await page.mouse.down();
      await page.mouse.move(right + 12, blankY + 2); await page.mouse.up();
      assert.ok(await el('drawer').isVisible(), '侧栏内拖到外侧不关闭');
      if (width > 500) await page.mouse.click(right + 22, blankY);
      else await page.touchscreen.tap(right + 22, blankY);
      await el('drawer').waitFor({ state: 'hidden' });
      assert.equal(await el('title').textContent(), '阅读与回看');
      if (width > 500) {
        const model = await el('model-chip').boundingBox();
        await el('menu').click();
        await page.mouse.click(model.x + model.width / 2, model.y + model.height / 2);
        await el('drawer').waitFor({ state: 'hidden' });
        assert.equal(await el('model-panel').isVisible(), false, '点遮罩只收起侧栏');
      }
    }
    for (const width of [1024, 1440]) {
      await page.setViewportSize({width,height:820});
      await page.locator('body[data-docked] #drawer').waitFor();
      const drawer = await el('drawer').boundingBox(), chat = await el('chat').boundingBox();
      assert.ok(chat.x >= drawer.x + drawer.width - 1);
      await el('text').fill('旋转后保留草稿');
      assert.equal(await el('drawer').evaluate(d=>d.matches(':modal')),false);
      await el('close').click(); await el('drawer').waitFor({state:'hidden'});
      await el('menu').click(); await el('drawer').waitFor();
      assert.equal(await el('text').inputValue(),'旋转后保留草稿');
    }
    await el('text').fill('');
    await page.setViewportSize({ width: 390, height: 844 });
    await el('menu').click();
    assert.equal(await el('focus-toggle').isVisible(), false);
    await el('theme').click(); await el('theme').click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('项目 16', { exact: true }).waitFor({ state: 'attached' });
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await el('open-more').click();
    assert.equal(await el('drawer').isVisible(), false);
    await option('重命名对话').click();
    const rename = page.getByRole('textbox', { name: '对话标题' });
    await rename.fill('在手机上改名'); await rename.press('Enter');
    await until(async () => (await el('title').textContent()) === '在手机上改名', 'rename reached host');

    await el('plus').click(); await option('工作区与会话工具').click();
    await option('桌面已安装插件').click();
    await until(async () => (await el('sheet-title').textContent()) === '桌面插件', 'native plugin menu');
    await el('sheet-back').click();
    assert.equal(await el('sheet-title').textContent(), '工作区与会话工具');
    await el('sheet-back').click(); assert.equal(await el('sheet-title').textContent(), '添加');
    await el('sheet-close').click();

    // A delayed desktop menu must not take the place of a newer, already open panel.
    await page.evaluate(() => {
      const send = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (String(url).endsWith('/plugins/list') && !window.delayedMenuStarted) {
          window.delayedMenuStarted = true;
          await new Promise(resolve => { window.finishMenuRead = resolve; });
          try { return await send(url, opts); } finally { window.delayedMenuEnded = true; }
        }
        return send(url, opts);
      };
    });
    await el('plus').click(); await option('工作区与会话工具').click(); await option('桌面已安装插件').click();
    await page.waitForFunction(() => window.delayedMenuStarted);
    await el('sheet-close').click(); await el('plus').click(); await page.evaluate(() => window.finishMenuRead());
    await page.waitForFunction(() => window.delayedMenuEnded);
    await option('命令面板').waitFor(); await el('sheet-close').click();

    await el('context-workspace').click(); await el('sheet-list').getByRole('button', { name: /项目 B/ }).click();
    await until(async () => (await el('context-name').textContent()) === '项目 B', 'workspace shortcut');
    assert.equal(await el('chat-project').textContent(), '项目 A');
    for (const label of ['model-name','effort-name']) {
      assert.equal(await el(label).evaluate(n=>n.closest('button').id),'model-chip');
      await el(label).click();
      await el('effort-range').waitFor();
      await el('effort-current').click();
      assert.equal(await el('model-search').isVisible(),false);
      await el('effort-model').click();
      await el('model-list').getByRole('button', {name:'DeepSeek-V4-Pro'}).waitFor();
      assert.equal(await el('effort-range').isVisible(),false);
      await page.keyboard.press('Escape');
      await el('effort-range').waitFor();
      assert.equal(await el('model-chip').getAttribute('aria-expanded'),'true');
      await page.keyboard.press('Escape');
      assert.equal(await el('model-chip').getAttribute('aria-expanded'),'false');
    }
    await el('menu').click();
    assert.equal(await el('find').isVisible(), false);
    await el('find-toggle').click();
    await el('find').fill('在手机上改名'); await el('chats').getByRole('button', { name: /在手机上改名/ }).first().waitFor();
    await page.locator('[data-tab=archived]').click();
    await el('chats').getByText('还没有归档的会话').waitFor();
    await page.locator('[data-tab=work]').click();
    await page.locator('.group-toggle').filter({ hasText: '项目 A' }).click();
    assert.equal(await el('chats').locator('.chat-main').count(), 0);
    await el('close').click();

    async function withinScreen(selector) {
      return page.locator(selector).evaluateAll(nodes => nodes.every(node => {
        if (!node.getClientRects().length) return true;
        const r = node.getBoundingClientRect();
        return r.left >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 && r.top >= -1 && r.width > 0;
      }));
    }
    for (const width of [320, 390, 430]) {
      await page.setViewportSize({ width, height: 600 });
      assert.ok(await withinScreen('#composer, #plus, #model-chip, #send'), 'composer width ' + width);
      assert.ok(await el('thread').evaluate(v => v.scrollWidth <= v.clientWidth + 1), 'history width ' + width);
      assert.ok(await page.locator('.md pre').first().evaluate(n => n.scrollWidth > n.clientWidth), 'code scrolls inside reply');
    }
    const reply = page.locator('.assistant-group').first(), blocks = reply.locator('.md-code-block');
    assert.equal(await blocks.count(),2);
    const firstBlock = blocks.nth(0), secondBlock = blocks.nth(1);
    assert.equal(await firstBlock.locator('.code-language').textContent(),'bash');
    const wrap = firstBlock.getByRole('button',{name:'自动换行'});
    await wrap.click();
    assert.equal(await wrap.getAttribute('aria-pressed'),'true');
    assert.equal(await secondBlock.getByRole('button',{name:'自动换行'}).getAttribute('aria-pressed'),'false');
    assert.ok(await firstBlock.locator('pre').evaluate(n=>n.scrollWidth<=n.clientWidth+1));
    if (engine === 'chromium') {
      await context.grantPermissions(['clipboard-read','clipboard-write'], {origin:base});
    } else {
      const captureClipboard=()=>{
        const nativeWrite=navigator.clipboard.writeText.bind(navigator.clipboard);
        Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:async value=>{
          await nativeWrite(value);
          window.fixtureCopied=value;
        }});
      };
      await context.addInitScript(captureClipboard);await page.evaluate(captureClipboard);
    }
    async function verifyCopy(button, expected) {
      await button.click();
      await until(async()=>await page.evaluate(engine=>engine==='chromium'?navigator.clipboard.readText():window.fixtureCopied,engine)===expected,'exact clipboard text');
    }
    await verifyCopy(firstBlock.getByRole('button',{name:'复制代码'}),snippet);
    await verifyCopy(secondBlock.getByRole('button',{name:'复制代码'}),otherSnippet);
    await verifyCopy(reply.locator('.message-tools').getByRole('button',{name:'复制',exact:true}),longAnswer);
    // A denied write must offer manual selection and must not report a successful copy.
    await page.evaluate(()=>{
      const original=Object.getOwnPropertyDescriptor(navigator.clipboard,'writeText');
      Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:()=>Promise.reject(new Error('fixture denied'))});
      window.restoreFixtureClipboard=()=>{if(original) Object.defineProperty(navigator.clipboard,'writeText',original);else delete navigator.clipboard.writeText;};
    });
    await secondBlock.locator('[data-code-action=copy]').click();
    await until(async()=>(await el('notice').innerText()).includes('长按代码'),'manual copy fallback');
    assert.equal(await page.evaluate(()=>getSelection().toString()),otherSnippet);
    assert.equal(await secondBlock.locator('[data-code-action=copy]').getAttribute('aria-label'),'复制代码');
    await page.evaluate(()=>{window.restoreFixtureClipboard();getSelection().removeAllRanges();});
    if (engine === 'chromium') {
      await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true}));
      await firstBlock.locator('[data-code-action=copy]').click();
      await until(async()=>(await el('notice').innerText())==='已复制代码','legacy copy succeeded');
      await page.evaluate(()=>delete navigator.clipboard);
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),snippet);
    }
    await wrap.click();
    await el('thread').evaluate(v => { v.scrollTop = 160; });
    await el('latest').waitFor();
    const place = await el('thread').evaluate(v => v.scrollTop);
    await client.send(session, '来自另一端', crypto.randomUUID());
    await page.locator('.bubble.user').filter({ hasText: '来自另一端' }).waitFor({ state: 'attached' });
    assert.ok(Math.abs((await el('thread').evaluate(v => v.scrollTop)) - place) < 4, 'incoming turn kept the reading position');
    await el('latest').click(); await until(async () => await distance() < 4, 'return to latest');

    await page.setViewportSize({ width: 320, height: 350 });
    await el('model-chip').click();await el('effort-range').waitFor();
    assert.ok(await withinScreen('#model-panel, #effort-model, #effort-range'),'effort card fits short viewport');
    await el('effort-model').click();
    assert.ok(await withinScreen('#model-panel, #model-search, #model-list, #model-back'),'model list fits short viewport');
    await el('model-back').click();await page.keyboard.press('Escape');
    await client.send(session, '保持运行', crypto.randomUUID()); await el('stop').waitFor();
    await el('text').fill('多行草稿\n'.repeat(18));
    assert.ok(await el('text').evaluate(n => n.scrollHeight > n.clientHeight), 'large draft scrolls');
    assert.ok(await withinScreen('#text, #plus, #access-chip, #model-chip, #stop, #steer, #send'), 'all running actions above keyboard-sized viewport');
    assert.ok((await el('model-chip').boundingBox()).width >= 44, '窄屏运行时模型按钮仍可点选');
    assert.equal(await el('send').getAttribute('aria-label'), '排队发送');
    resumeModel(); await el('stop').waitFor({ state: 'hidden' }); await el('text').fill('');

    await page.setViewportSize({ width: 390, height: 844 });
    const first = page.locator('.user-group').filter({ hasText: '长历史' }).first();
    assert.deepEqual(await first.getByRole('button').evaluateAll(bs => bs.map(b=>b.getAttribute('aria-label'))), ['复制']);
    if (engine === 'chromium') {
      await context.grantPermissions(['clipboard-read','clipboard-write'], { origin:base });
      await first.getByRole('button',{name:'复制'}).click();
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'长历史');
    }
    await page.locator('.assistant-group').first().getByRole('button',{name:'在新对话中分支'}).click();
    await until(async () => {
      const id = await page.evaluate(() => sessionStorage.getItem('replica-session'));
      return id && id !== session && (await client.messages(id)).messages.some(m => m.role === 'user' && m.text === '长历史');
    }, 'fork of selected message');
    const fork = await page.evaluate(() => sessionStorage.getItem('replica-session'));
    assert.deepEqual((await client.messages(fork)).messages.filter(m => m.role === 'user').map(m => m.text), ['长历史']);
    assert.ok((await client.messages(session)).messages.some(m => m.text === '来自另一端'));
    const ids=async()=>(await client.workspaces()).items.flatMap(w=>w.sessionIds).sort();
    const beforeNew=await ids();
    await el('menu').click(); await el('new').click(); await el('empty').waitFor();
    await el('model-chip').click(); await el('effort-range').waitFor();await page.keyboard.press('Escape');
    await el('menu').click();
    for(const folded of await el('chats').locator('.group-toggle[aria-expanded=false]').all())await folded.click();
    assert.equal(await el('chats').getByText('新对话',{exact:true}).count(),0);
    await el('chats').locator('.chat-main').first().click();
    await page.reload(); await el('menu').click();
    assert.deepEqual(await ids(),beforeNew);
    assert.equal(await el('chats').getByText('新对话',{exact:true}).count(),0);
    await el('new').click(); await el('empty').waitFor();
    await el('text').fill('流式复制测试');await el('send').click();
    const created=await until(async()=>{
      const id=await page.evaluate(()=>sessionStorage.getItem('replica-session'));
      return id && !beforeNew.includes(id) && id;
    },'first send materializes the draft');
    assert.equal((await client.call('sessions')).chats.find(c=>c.id===created)?.cwd,b);
    const draftBlock=el('draft').locator('.md-code-block');
    await draftBlock.waitFor();
    await draftBlock.getByRole('button',{name:'自动换行'}).click();
    await verifyCopy(draftBlock.getByRole('button',{name:'复制代码'}),firstChunk);
    finishStream();
    const finalBlock=page.locator('.assistant-group .md-code-block').last();
    await finalBlock.waitFor();
    const streamResult=firstChunk+'\n  echo done';
    assert.equal(await finalBlock.getByRole('button',{name:'自动换行'}).getAttribute('aria-pressed'),'true');
    await verifyCopy(finalBlock.getByRole('button',{name:'复制代码'}),streamResult);
    if (process.env.REPLICA_PREVIEW_DIR) {
      await finalBlock.evaluate(n=>n.scrollIntoView({block:'center'}));
      await finalBlock.screenshot({path:join(process.env.REPLICA_PREVIEW_DIR,'code.png'),animations:'disabled'});
    }
    assert.deepEqual(errors, []);
    console.log('PASS ' + engine + ' 手机布局、阅读位置、主题、工作区、菜单往返、消息操作、指定消息分支与窄屏运行操作');
  } finally { resumeModel(); finishStream(); await context.close(); await browser.close(); }
}, { respond });
