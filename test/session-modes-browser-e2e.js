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
    await page.setViewportSize({ width: 320, height: 568 });
    await el('access-chip').click();
    await readOnly.waitFor();
    const box = await el('mode-dialog').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 320.5 && box.y >= 0 && box.y + box.height <= 568.5);
    await el('mode-close').click();
    await context.setOffline(true);
    await el('send').click();
    await el('outbox').waitFor({ state: 'visible' });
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
    await el('agent-chip').click();
    await until(async () => await pick(minimal).isDisabled(), '首轮后锁定');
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
