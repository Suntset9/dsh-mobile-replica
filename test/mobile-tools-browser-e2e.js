import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withPhoneHost, until } from './phone-host-fixture.js';
const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright'),
  engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
await withPhoneHost(async ({ client, store, base, a, root }) => {
  const id = (await client.newSession(a)).id;
  await client.send(id, '手机界面验收', crypto.randomUUID());
  await until(
    async () => (await client.messages(id)).messages.some((m) => m.role === 'assistant'),
    '首条回复'
  );
  await client.rename(id, '已有会话');
  await writeFile(join(a, '手机资料.md'), 'test');
  const browser = await pw[engine].launch({
    headless: true,
    ...(engine === 'chromium' ? { executablePath: process.env.REPLICA_BROWSER_PATH } : {}),
  });
  try {
    const page = await browser.newPage({ ...pw.devices['iPhone 13'], defaultBrowserType: undefined }),
      errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const el = (id) => page.locator('#' + id),
      button = (label) => el('sheet-list').getByRole('button', { name: label, exact: true });
    await page.goto(base + '/m/');
    await el('code').fill(store.invite());
    await el('connect').click();
    await page.getByText('本地模型已完成', { exact: true }).first().waitFor();
    const device = store.devices().find((d) => d.id !== client.device.id);
    store.setTier(device.id, 'full');
    await el('menu').click();
    await el('new').click();
    await el('drawer').waitFor({ state: 'hidden' });
    await el('text').fill('@手机资料');
    await el('references').getByRole('option', { name: '手机资料.md' }).click();
    assert.equal(await el('text').inputValue(), '@手机资料.md ');
    await el('text').fill('@已有会话');
    await el('references').getByRole('option', { name: '已有会话' }).click();
    assert.match(await el('text').inputValue(), /dsh-session:/);
    await el('text').fill('切换时保留的草稿');
    await el('menu').click();
    const statsRead = page.waitForResponse((r) => r.url().endsWith('/session/stats') && r.ok());
    await el('chats').locator('.chat-main').filter({ hasText: '已有会话' }).click();
    await statsRead;
    await page.reload();
    await el('menu').click();
    assert.equal(
      await el('chats')
        .getByText(/切换时保留的草稿/)
        .count(),
      0
    );
    await el('new').click();
    await el('drawer').waitFor({ state: 'hidden' });
    assert.equal(await el('text').inputValue(), '切换时保留的草稿');
    await el('text').fill('');
    await el('menu').click();
    await el('chats').locator('.chat-main').filter({ hasText: '已有会话' }).click();
    await el('menu').click();
    assert.equal(
      await el('chats')
        .getByText(/草稿 ·/)
        .count(),
      0
    );
    await el('close').click();
    const save = page.locator('.assistant-group').first().getByRole('button', { name: '保存回复到项目文件' });
    await save.click();
    await el('text-entry').locator('input:visible,textarea:visible').fill('手机留存.md');
    await el('text-entry').getByRole('button',{name:'确定'}).click();
    await until(async () => readFile(join(a, '手机留存.md'), 'utf8').catch(() => null), '真实项目文件');
    await el('open-more').click();
    const downloading = page.waitForEvent('download');
    await button('导出完整会话日志').click();
    const download = await downloading;
    assert.ok(download.suggestedFilename().endsWith('.zip'));
    await el('plus').click();
    await button('工作区与会话工具').click();
    await button('后台作业与团队').click();
    await el('sheet-list')
      .getByRole('button', { name: /工作流阶段与成员/ })
      .click();
    await el('inspection-text').getByText('此会话尚无工作流记录').waitFor();
    await el('inspection-close').click();
    const openTools = async () => {
      await el('plus').click();
      await button('工作区与会话工具').click();
    };
    await openTools();
    await button('模型渠道').click();
    await button('宿主凭据').click();
    await button('按引用名查找').waitFor();
    await button('按引用名查找').click();
    await el('text-entry').locator('input:visible,textarea:visible').fill('REPLICA_PHONE_FIXTURE');
    await el('text-entry').getByRole('button',{name:'确定'}).click();
    await button('设置密钥').click();
    await el('secret-input').locator('input').fill('local-fixture');
    await el('secret-input').getByRole('button',{name:'保存'}).click();
    await button('更换密钥').waitFor();
    assert.equal(await el('secret-input').locator('input').inputValue(),'');
    assert.ok(!(await el('sheet-list').textContent()).includes('local-fixture'));
    page.once('dialog', d => d.accept());
    await button('清除已存密钥').click();
    await button('设置密钥').waitFor();
    await el('sheet-close').click();
    await openTools();
    await button('通过 Mac 单独询问模型').click();
    await el('sheet-list').getByRole('button',{name:/带当前会话最近正文/}).click();
    await el('text-entry').locator('input:visible,textarea:visible').fill('当前会话的独立问题');
    await el('text-entry').getByRole('button',{name:'确定'}).click();
    await el('inspection-text').getByText('本地模型已完成',{exact:true}).waitFor();
    await el('inspection-close').click();
    await openTools();
    await button('用量与账户').click();
    await button('今天').click();
    await until(async () => (await el('inspection-text').textContent()).includes('轮对话'), '用量面板');
    await el('inspection-close').click();
    await openTools();
    await button('宿主偏好').click();
    const size = el('sheet-list').getByRole('button', { name: /桌面正文字号/ });
    await size.click();
    const numeric = el('number-pref-value');
    const oldSize = await numeric.inputValue(),
      newSize = oldSize === '16' ? '15' : '16';
    await numeric.fill('30');
    await el('number-pref').getByRole('button', { name: '保存' }).click();
    assert.equal(await el('number-pref').isVisible(), true);
    await el('number-pref').getByRole('button', { name: '取消' }).click();
    await size.click();
    assert.equal(await numeric.inputValue(), oldSize);
    await numeric.fill(newSize);
    await el('number-pref').getByRole('button', { name: '保存' }).click();
    await size.filter({ hasText: newSize }).waitFor();
    await el('sheet-close').click();
    await client.send(id,'fixture-start-child',crypto.randomUUID());
    const child = await until(async () => (await client.call('subagent/list',{session:id})).items.find(c => c.mode === 'continuable'),'真正的子代理');
    await openTools(); await button('子代理').tap(); await el('sheet-list').getByRole('button').first().tap();
    await button('查看实时对话').tap();
    await el('child-log').locator('article').filter({hasText:'本地模型已完成'}).first().waitFor();
    store.setTier(client.device.id,'full');
    await client.call('subagent/prompt',{session:id,child:child.id,text:'手机可见的补充要求',requestId:crypto.randomUUID()});
    await el('child-log').locator('article').filter({hasText:'手机可见的补充要求'}).first().waitFor();
    await el('child-view').getByRole('button',{name:'关闭'}).tap();
    const localPanel=await browser.newPage();
    await localPanel.goto(base+'/m/settings.html');
    await localPanel.waitForFunction(()=>Number(document.querySelector('#dev-count').textContent)>0);
    await localPanel.locator('#gen').click();
    await localPanel.waitForFunction(()=>document.querySelector('#code').textContent.trim().length===87);
    await localPanel.close();
    assert.deepEqual(errors, []);
    console.log(
      'PASS',
      engine,
      '未发送草稿、文件与会话补全、另存回复、原生 ZIP 下载、工作流、用量与宿主设置'
    );
  } finally {
    await browser.close();
  }
});
