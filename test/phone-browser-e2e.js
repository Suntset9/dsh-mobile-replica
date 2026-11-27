// Optional mobile viewport regression. Run with Playwright installed or REPLICA_PLAYWRIGHT_PATH set.
import assert from 'node:assert/strict';
import { withPhoneHost, until } from './phone-host-fixture.js';
const { chromium, devices } = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1MAAAAASUVORK5CYII=',
  'base64'
);
await withPhoneHost(async ({ client, store, a, base }) => {
  const { id } = await client.newSession(a);
  await client.send(id, 'browser-start', crypto.randomUUID());
  const browser = await chromium.launch({ executablePath: process.env.REPLICA_BROWSER_PATH, headless: true });
  const ctx = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined });
  try {
    const page = await ctx.newPage(),
      errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '/m/');
    await page.locator('#code').fill(store.invite());
    await page.locator('#connect').click();
    await page.locator('#messages .bubble.user').first().waitFor();
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller)
        await new Promise((r) =>
          navigator.serviceWorker.addEventListener('controllerchange', r, { once: true })
        );
    });
    await page.locator('#model-chip').click();
    await page.locator('#effort-model').click();
    await page.locator('#model-list button').filter({ hasText: 'DeepSeek-V4-Pro' }).click();
    await until(async () => (await page.locator('#model-name').textContent()).includes('Pro'), 'model chip');
    await until(() => page.locator('#effort-range').isEnabled(), 'native effort scale ready');
    await page.locator('#effort-range').focus();
    await page.locator('#effort-range').press('ArrowLeft');
    await until(
      async () => (await client.models(id)).current.reasoningEffort === 'low',
      'native reasoning level'
    );
    await page.locator('#effort-model').click();
    await page.locator('#model-list button').filter({ hasText: 'Fixture Vision' }).click();
    await until(
      async () => (await client.models(id)).current.model === 'fixture-vision',
      'fixture vision model'
    );
    await page.locator('#effort-card').waitFor();
    await page.locator('#effort-track').waitFor({state:'hidden'});
    await page.keyboard.press('Escape');
    await ctx.setOffline(true);
    await page.locator('#image').setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: image });
    await page.locator('#pending img').waitFor();
    await page.locator('#text').fill('offline-persisted-picture');
    await page.locator('#send').click();
    await page
      .locator('#outbox')
      .getByText(/offline-persisted-picture/)
      .waitFor();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page
      .locator('#outbox')
      .getByText(/offline-persisted-picture/)
      .waitFor();
    await page.locator('#text').fill('newer draft');
    await ctx.setOffline(false);
    await until(async () => {
      const r = await client.messages(id);
      return (
        r.messages.some((m) => m.role === 'user' && m.text === 'offline-persisted-picture') &&
        r.messages.some((m) => m.role === 'image')
      );
    }, 'restored attachment');
    await until(async () => !(await page.locator('#outbox').isVisible()), 'queue emptied');
    assert.equal(await page.locator('#text').inputValue(), 'newer draft');
    await page.evaluate(() => {
      const original = window.fetch;
      let lose = true;
      window.fetch = async function (input, options) {
        const result = await original.call(this, input, options);
        if (lose && String(input).endsWith('/session/send') && result.ok) {
          lose = false;
          throw new TypeError('discarded acknowledgement');
        }
        return result;
      };
    });
    await page.locator('#text').fill('lost-ack-single');
    await page.locator('#send').click();
    await until(
      async () => (await client.messages(id)).messages.some((m) => m.text === 'lost-ack-single'),
      'native received before lost ack'
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await until(
      async () =>
        (await page.locator('#chat').isVisible()) &&
        !(await page.locator('#outbox').isVisible()) &&
        (await page.locator('#messages').textContent()).includes('lost-ack-single'),
      'reload reconciliation'
    );
    assert.equal(
      (await client.messages(id)).messages.filter((m) => m.role === 'user' && m.text === 'lost-ack-single')
        .length,
      1
    );
    await page.getByRole('button', { name: '查看大图' }).first().click();
    await page.locator('#viewer-img').waitFor();
    await until(() => page.locator('#viewer-img').evaluate(img => img.complete && img.naturalWidth > 0), 'historical image preview');
    await page.locator('#viewer').click({position:{x:3,y:3}});
    await page.locator('#plus').click();
    await page.locator('#sheet-list button').filter({ hasText: '工作区与会话工具' }).click();
    await page.locator('#sheet-list button').filter({ hasText: '桌面已安装插件' }).click();
    await page.locator('#sheet-list button').filter({ hasText: '全部已登记插件' }).click();
    assert.ok((await page.locator('#sheet-list button').count()) > 5);
    const nativeControl = page
      .locator('#sheet-list button')
      .filter({ hasText: '@deepseek-ai/dsh-schedule' })
      .first();
    await nativeControl.click();
    await page.locator('#sheet-list button').filter({ hasText: '定时任务' }).click();
    await page.locator('#sheet-list button').filter({ hasText: '新建任务' }).waitFor();
    assert.deepEqual(errors, []);
    console.log(
      '通过：手机尺寸 Chromium 的模型与推理选择、断网图片排队、关闭/重载后恢复、保留新草稿、丢回包只投递一次、桌面插件入口'
    );
  } finally {
    await ctx.close();
    await browser.close();
  }
});
