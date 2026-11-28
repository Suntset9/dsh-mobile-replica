import assert from 'node:assert/strict';
import { withPhoneHost, until } from './phone-host-fixture.js';
import { modeLabel } from '../public/session-modes.js';
const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
await withPhoneHost(async ({ client, store, base, a }) => {
  const earlier = await client.newSession(a);
  await client.send(earlier.id, '已有的会话', crypto.randomUUID());
  await until(
    async () => (await client.messages(earlier.id)).messages.some((m) => m.role === 'assistant'),
    '已有回复'
  );
  await client.rename(earlier.id, '原会话');
  const before = await client.call('session/modes', {});
  const browser = await pw[engine].launch({
    headless: true,
    ...(engine === 'chromium' ? { executablePath: process.env.REPLICA_BROWSER_PATH } : {}),
  });
  try {
    const context = await browser.newContext({ ...pw.devices['iPhone 13'], defaultBrowserType: undefined });
    const page = await context.newPage(),
      el = (id) => page.locator('#' + id);
    const failures = [];
    page.on('pageerror', (e) => failures.push(e.message));
    const pick = (name) => el('mode-options').getByRole('button', { name, exact: true });
    await page.goto(base + '/m/');
    await el('code').fill(store.invite());
    await el('connect').click();
    await page.getByText('本地模型已完成', { exact: true }).first().waitFor();
    assert.equal(await el('agent-chip').isVisible(), false, '已有回复的会话隐藏预设选择器');
    store.setTier(store.devices().find((d) => d.id !== client.device.id).id, 'full');
    await el('menu').click();
    await el('new').click();
    await el('drawer').waitFor({ state: 'hidden' });
    const minimal = modeLabel('agent', 'minimal', before.agents);
    await el('agent-chip').click();
    await pick(minimal).click();
    await el('mode-dialog').waitFor({ state: 'hidden' });
    assert.equal(await el('agent-label').textContent(), minimal);
    assert.equal((await client.call('sessions')).chats.length, 1);
    await el('access-chip').click();
    const readOnly = pick('仅可查看');
    await readOnly.waitFor();
    if (before.permissionRuntime === 'verified') {
      await readOnly.click();
      await el('mode-dialog').waitFor({ state: 'hidden' });
      await el('access-chip').click();
      await pick('完全权限').click();
      await el('mode-confirm').waitFor();
      assert.ok(await el('mode-accept').isDisabled());
      await el('mode-cancel').click();
      assert.equal(await readOnly.getAttribute('aria-pressed'), 'true');
      await el('mode-close').click();
    } else {
      assert.ok(await readOnly.isDisabled());
      assert.equal(await el('access-state').textContent(), '未隔离');
      assert.match(await el('mode-note').textContent(), /文件与执行保护/);
      await el('mode-close').click();
    }
    if (engine === 'chromium') {
      await page.setViewportSize({ width: 390, height: 844 });
      await el('access-chip').click(); await readOnly.waitFor();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
      await page.waitForFunction(() => {
        const v = visualViewport, b = document.getElementById('mode-dialog').getBoundingClientRect();
        return v.scale > 1.9 && b.left >= v.offsetLeft && b.right <= v.offsetLeft + v.width + 1 &&
          b.top >= v.offsetTop && b.bottom <= v.offsetTop + v.height + 1;
      });
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
      await cdp.detach();
      await el('mode-close').click();
    }
    await el('text').fill('切换会话保留模式');
    await el('menu').click();
    await el('chats')
      .getByRole('button', { name: /原会话/ })
      .first()
      .click();
    await el('menu').click();
    await el('new').click();
    await el('drawer').waitFor({ state: 'hidden' });
    assert.equal(await el('agent-label').textContent(), minimal);
    assert.equal(await el('text').inputValue(), '切换会话保留模式');
    for (const [width, height] of [[920, 850], [667, 375], [390, 844], [320, 568]]) {
      await page.setViewportSize({ width, height });
      const plus = await el('plus').boundingBox(), shield = await el('access-chip').boundingBox();
      const gap = shield.x - (plus.x + plus.width);
      assert.ok(gap >= 0 && gap <= 8, '盾牌紧邻添加按钮，视口宽度 ' + width);
      assert.ok(shield.height >= 44 && shield.width >= 44, '权限入口有足够的触控区域');
      if (await el('access-state').isVisible()) {
        const icon = await el('access-chip').locator('svg').boundingBox(), label = await el('access-state').boundingBox();
        assert.ok(label.x >= icon.x + icon.width && Math.abs(label.y + label.height/2 - icon.y - icon.height/2) < 2, '权限状态与盾牌横向对齐');
      }
      await el('access-chip').click();
      await readOnly.waitFor();
      const box = await el('mode-dialog').boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5 && box.y >= 0 && box.y + box.height <= height + 0.5);
      assert.ok(box.y + box.height <= shield.y && shield.y - box.y - box.height < 12, '权限菜单紧贴入口上方');
      await el('mode-close').click();
    }
    await context.setOffline(true);
    await el('send').click();
    await el('outbox').waitFor({ state: 'visible' });
    assert.equal(await el('agent-chip').isVisible(), false, '离线首发已入队，预设随首条消息固定');
    assert.equal((await client.call('sessions')).chats.length, 1);
    await context.setOffline(false);
    const sent = await until(
      async () => (await client.call('sessions')).chats.find((c) => c.id !== earlier.id),
      '恢复连接后的首条消息'
    );
    await until(
      async () => (await client.messages(sent.id)).messages.some((m) => m.role === 'assistant'),
      '回复'
    );
    const actual = await client.call('session/modes', { session: sent.id });
    assert.equal(actual.agentCurrent, 'minimal');
    if (before.permissionRuntime === 'verified') assert.equal(actual.permissionCurrent, 'read-only');
    assert.equal(
      (await client.call('session/modes', { session: earlier.id })).agentCurrent,
      before.agentDefault
    );
    assert.equal(await el('agent-chip').isVisible(), false, '首轮后隐藏预设选择器');
    assert.ok(await el('access-chip').isVisible(), '开始会话后仍能查看访问权限');
    const menuItem = (name) => el('sheet-list').getByRole('button', { name, exact: true });
    await el('plus').click(); await menuItem('工作区与会话工具').click(); await menuItem('代理预设').click();
    await el('sheet-list').getByRole('button').first().click();
    await menuItem('查看预设').waitFor();
    assert.equal(await menuItem('应用到当前空白会话').count(), 0);
    await el('sheet-close').click();

    const blank = await client.newSession(a);
    await client.rename(blank.id, '桌面空白会话');
    await el('menu').click();
    await el('chats').getByRole('button', { name: /桌面空白会话/ }).first().click();
    await el('agent-chip').click(); await pick(minimal).waitFor();
    await client.send(blank.id, '从另一端开始首轮', crypto.randomUUID());
    await el('mode-dialog').waitFor({state:'hidden'});
    assert.equal(await el('agent-chip').isVisible(), false, '桌面开始首轮时收起手机上的预设菜单');
    assert.deepEqual(failures, []);
    console.log(
      'PASS',
      engine,
      before.permissionRuntime,
      '输入框两个入口、窄屏、草稿切换、离线首发和首轮锁定'
    );
  } finally {
    await browser.close();
  }
});
