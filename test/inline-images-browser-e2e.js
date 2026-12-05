import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withPhoneHost, until } from './phone-host-fixture.js';

const browsers = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
await withPhoneHost(async ({base, client, store, a:workspace}) => {
  const browser = await browsers[engine].launch({headless:true,
    ...(engine === 'chromium' ? {executablePath:process.env.REPLICA_BROWSER_PATH} : {})});
  try {
    const page = await browser.newPage({...browsers.devices['iPhone 13'], locale:'zh-CN'});
    await page.goto(base + '/m/');
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 240;
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await writeFile(join(workspace, 'fixture.png'), Buffer.from(png, 'base64'));
    const {id} = await client.newSession(workspace);
    await client.send(id, 'fixture-link', crypto.randomUUID());
    await until(async () => (await client.messages(id)).messages.some(m =>
      m.role === 'assistant' && m.text?.includes('fixture.png')), 'workspace image in the reply');

    await page.locator('#code').fill(store.invite());
    await page.locator('#connect').click();
    const card = page.locator('button.local-image[data-image-path="fixture.png"]');
    async function checkCard() {
      await card.waitFor({state:'visible'});
      assert.equal(await card.count(), 1);
      const paragraph = card.locator('..');
      assert.equal(await paragraph.evaluate(p => p.tagName), 'P');
      assert.equal(await paragraph.getByRole('link', {name:'资料'}).count(), 1);
      assert.ok(!(await paragraph.textContent()).includes('!图片'));
      await card.click();
      await page.locator('#viewer[open]').waitFor();
      await until(() => page.locator('#viewer-img').evaluate(img => img.complete && img.naturalHeight === 240), 'full image');
      assert.equal(await card.locator('img').count(), 1);
      assert.equal(await card.locator('.image-label').textContent(), '图片');
      await page.keyboard.press('Escape');
      await page.locator('#viewer').waitFor({state:'hidden'});
    }
    await checkCard();
    await page.reload();
    await checkCard();
    console.log('PASS ' + engine + ' · image rendered in place and full-size viewer reopened after reload');
  } finally {
    await browser.close();
  }
});
