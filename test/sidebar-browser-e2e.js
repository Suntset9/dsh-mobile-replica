// Isolated gateway, registered workspaces and real paired browser. Both engines exercise touch.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { withPhoneHost, until } from './phone-host-fixture.js';

const browsers = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
const answer = '周末安排好了。\n\n### 周六上午\n\n去河边散步，回来顺路买菜。\n\n### 周日下午\n\n留给阅读和整理照片。';
await withPhoneHost(async ({ base, client, store, a, b }) => {
  const titles = ['整理项目笔记', '周会纪要', '阅读清单', '检查手机通知', '下周的工作安排', '周末计划', '旅行路线'];
  for (const title of titles) {
    const {id} = await client.newSession(a);
    await client.send(id, '周末怎么安排？ ' + (title === '整理项目笔记' ? '留一段安静的时间。' : ''), crypto.randomUUID());
    await until(async () => (await client.messages(id)).messages.some(m => m.role === 'assistant'), '创建隔离会话');
    await client.rename(id, title);
  }
  const {id: other} = await client.newSession(b);
  await client.rename(other, '应用界面设计');
  await writeFile(join(b, '项目 B 资料.txt'), '工作区菜单校验');

  const browser = await browsers[engine].launch({ headless:true, ...(engine === 'chromium' ? {executablePath:process.env.REPLICA_BROWSER_PATH} : {}) });
  try {
    const context = await browser.newContext({ ...browsers.devices['iPhone 13'], defaultBrowserType: undefined,
      deviceScaleFactor: 2, viewport:{width:390,height:844}, colorScheme:'light', reducedMotion:'reduce' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const el = id => page.locator('#' + id);
    const rows = el('chats').locator('.chat-row');
    const named = title => page.locator('.chat-row').filter({has:page.getByText(title, {exact:true})});
    const capture = async name => {
      if (!process.env.REPLICA_PREVIEW_DIR) return;
      await el('notice').waitFor({state:'hidden'});
      await page.screenshot({path:join(process.env.REPLICA_PREVIEW_DIR, name + '.png'),animations:'disabled'});
    };
    await page.goto(base + '/m/');
    await el('code').fill(store.invite()); await el('connect').click();
    await el('menu').tap();
    await el('find-toggle').tap(); await el('find').fill('周末计划'); await named('周末计划').locator('.chat-main').tap();
    await page.getByText('留给阅读和整理照片。', {exact:true}).waitFor();
    await el('menu').tap();
    await until(async () => (await el('route-time').textContent()).includes('ms'), '已记录网关握手耗时');
    assert.equal(await el('route-name').textContent(), '本机');
    assert.equal(await el('drawer-update').isVisible(), false);
    const active = named('周末计划');
    assert.equal(await active.locator('.chat-main').getAttribute('aria-current'), 'true');
    assert.ok(await active.locator('.row-pin').isVisible());
    assert.ok(await active.locator('.row-archive').isVisible());
    assert.equal(await named('整理项目笔记').count(), 0);
    const preview = el('chats').locator('.group-preview').first();
    await preview.tap(); await named('整理项目笔记').waitFor();
    await preview.tap(); await named('整理项目笔记').waitFor({state:'detached'});
    await capture('sidebar-light');
    const rects = await page.evaluate(() => ({
      drawer: document.querySelector('#drawer').getBoundingClientRect().right,
      chat: document.querySelector('#chat').getBoundingClientRect().left
    }));
    assert.ok(Math.abs(rects.chat - rects.drawer) < 2, '聊天页随侧栏移至右侧');
    await el('drawer-route').tap(); await el('sheet-title').getByText('电脑与线路').waitFor();
    await el('sheet-close').tap();
    const projectMenu = page.getByRole('button', { name:'项目 B的工作区操作', exact:true });
    await projectMenu.tap(); await el('sheet-list').getByRole('button', {name:'浏览工作区文件'}).tap();
    await el('sheet-list').getByText('项目 B 资料.txt').waitFor(); await el('sheet-back').tap();
    await el('sheet-list').getByRole('button', {name:/用于新对话和上传/}).tap();
    assert.equal(await el('ws-label').textContent(), '项目 B');
    await page.getByRole('button', {name:'项目 A的工作区操作',exact:true}).tap();
    await el('sheet-list').getByRole('button', {name:/用于新对话和上传/}).tap();
    assert.equal(await el('ws-label').textContent(), '项目 A');
    await el('device-toggle').tap(); await el('device-groups').waitFor({state:'hidden'});
    await el('close').tap(); await el('menu').tap(); assert.equal(await el('device-groups').isVisible(),false);
    await el('find-toggle').tap(); await el('find').fill('整理项目笔记'); await named('整理项目笔记').waitFor();
    await el('find').press('Escape'); assert.equal(await el('device-groups').isVisible(),false);
    await el('device-toggle').tap();
    await active.locator('.row-pin').tap();
    await el('focus-list').getByText('周末计划', {exact:true}).waitFor();
    await active.getByRole('button', {name:'取消置顶',exact:true}).tap();
    await el('focus-toggle').waitFor({state:'hidden'});
    await active.getByRole('button', {name:'归档',exact:true}).tap();
    await active.waitFor({state:'detached'});
    await page.locator('[data-tab=archived]').tap(); await active.getByRole('button',{name:'取消归档',exact:true}).tap();
    await active.waitFor({state:'detached'});
    await page.locator('[data-tab=work]').tap(); await active.waitFor();
    await el('theme').tap(); await el('theme').tap();
    await until(async () => await page.locator('html').getAttribute('data-theme') === 'dark', '深色主题');
    await capture('sidebar-dark');
    for (const width of [320,390,430,920]) {
      await page.setViewportSize({width,height:700});
      assert.ok(await el('drawer').evaluate(n => n.scrollWidth <= n.clientWidth + 1), '侧栏宽度 ' + width);
      const small = await el('drawer').locator('.list-head button:visible, .list-head summary:visible, #find-toggle, #ws-add, .chat-row.on button:visible').evaluateAll(nodes =>
        nodes.filter(n => n.offsetWidth < 44 || n.offsetHeight < 44).map(n => [n.id || n.className, n.offsetWidth, n.offsetHeight]));
      assert.deepEqual(small, [], '工具按钮触控面积 ' + width + ' ' + JSON.stringify(small));
    }
    await page.setViewportSize({width:390,height:844});
    await el('theme').tap(); await el('close').tap();
    await capture('chat-light');
    assert.equal(await el('title').textContent(), '周末计划');
    await el('menu').tap();
    await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
    // A different script URL with the same scope installs a real waiting worker.
    await page.evaluate(()=>navigator.serviceWorker.register('/m/sw.js?drawer-test=update',{scope:'/m/',updateViaCache:'none'}).then(()=>true));
    await el('drawer-update').waitFor();
    await el('update-details').tap(); await el('sheet-list').getByText('加载已下载的手机更新').waitFor();
    await el('sheet-close').tap(); await el('update-dismiss').tap(); await el('drawer-update').waitFor({state:'hidden'});
    await el('close').tap(); await el('menu').tap();
    assert.equal(await el('drawer-update').isVisible(),false);
    assert.ok(await rows.count() >= 5); assert.deepEqual(errors,[]);
    console.log('PASS',engine,'侧栏层级、搜索、线路、折叠、快捷操作、触控范围、真实更新提示');
  } finally { await browser.close(); }
}, {respond: () => ({text:answer})});
