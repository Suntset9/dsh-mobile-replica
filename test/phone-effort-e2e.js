import assert from 'node:assert/strict';
import { join } from 'node:path';
import { withPhoneHost, until } from './phone-host-fixture.js';

const browsers = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
await withPhoneHost(async ({ base, client, store, a }) => {
  const { id } = await client.newSession(a);
  const catalog = await client.models(id);
  const provider = catalog.groups.find(g => g.models.some(m => m.name === 'DeepSeek-V4-Pro'));
  const model = provider.models.find(m => m.name === 'DeepSeek-V4-Pro'), levels = model.reasoning.efforts;
  await client.selectModel(id, { provider: provider.id, model: model.id, reasoningEffort: model.reasoning.defaultEffort });
  await client.rename(id, '模型与思考等级');
  const browser = await browsers[engine].launch({ headless: true, ...(engine === 'chromium' ? { executablePath: process.env.REPLICA_BROWSER_PATH } : {}) });
  const context = await browser.newContext({ ...browsers.devices['iPhone 13'], viewport: {width:390,height:844}, deviceScaleFactor:2, locale:'zh-CN', colorScheme:'dark', reducedMotion:'no-preference' });
  try {
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const el = key => page.locator('#' + key);
    await page.goto(base + '/m/');
    await el('code').fill(store.invite()); await el('connect').click();
    await until(async () => await el('model-name').textContent() === model.name, 'paired with current model');
    await el('model-chip').click(); await el('effort-range').waitFor();
    const panel = el('model-panel'), range = el('effort-range'), track = el('effort-track');
    const current = () => el('effort-current').textContent();
    const persisted = async () => (await client.models(id)).current.reasoningEffort;
    const idle = () => until(async () => !await panel.getAttribute('aria-busy'), 'selection acknowledged');
    const animation = () => page.locator('.effort-fill').evaluate(n => ['::before','::after'].map(p => getComputedStyle(n,p).animationName));
    const paint = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const thumbX = () => page.locator('.effort-thumb').evaluate(n => { const r = n.getBoundingClientRect(); return r.left + r.width / 2; });
    const preview = async name => {
      if (!process.env.REPLICA_PREVIEW_DIR) return;
      const rect = await panel.boundingBox(), edge = 2;
      await page.screenshot({path:join(process.env.REPLICA_PREVIEW_DIR,name+'.png'),clip:{x:rect.x-edge,y:rect.y-edge,width:rect.width+2*edge,height:rect.height+2*edge}});
    };
    assert.ok((await panel.boundingBox()).height <= 108, 'compact opening card');
    assert.equal(await el('effort-card').locator('.effort-bolt, #effort-reset').count(),0);
    assert.equal(await el('model-search').isVisible(), false);
    assert.equal(await el('codex-model-reset').isVisible(),false);
    await el('effort-current').click();
    assert.equal(await panel.getAttribute('data-view'), 'effort');
    await preview('effort-normal');
    await el('effort-model').click();
    assert.equal(await el('model-search').isVisible(), true);
    assert.equal(await range.isVisible(), false);
    await el('model-search').fill('unlisted-model'); await el('model-panel-note').getByText('没有匹配的模型').waitFor();
    await el('model-search').fill('');
    await preview('effort-models');
    await el('model-list').getByRole('button',{pressed:true}).click();
    await range.waitFor();

    await page.evaluate(() => {
      const orig = window.fetch;
      window.selectionWrites = 0;
      window.fetch = (...args) => {
        if (String(args[0]).endsWith('/session/select-model')) window.selectionWrites++;
        return orig(...args);
      };
      document.querySelector('#effort-track').addEventListener('pointerdown', e => {window.dragId=e.pointerId;});
    });
    const writes = () => page.evaluate(() => window.selectionWrites);
    const travel = await page.locator('.effort-travel').boundingBox(), y = travel.y + travel.height / 2;
    const x = f => travel.x + f * travel.width;
    async function at(f) {
      await page.mouse.move(x(f),y); await paint();
      assert.ok(Math.abs(await thumbX() - x(f)) < 2, 'thumb follows physical position at ' + f);
    }
    await page.mouse.move(await thumbX(),y); await page.mouse.down();
    for (const f of [.51,.53,.55,.78,.97]) await at(f);
    assert.equal(await current(), levels.at(-1).name);
    assert.deepEqual(await animation(), ['effort-glow','effort-stars']);
    assert.equal(await writes(), 0);
    assert.equal(await persisted(), model.reasoning.defaultEffort);
    await track.evaluate(n => n.dispatchEvent(new PointerEvent('pointercancel',{pointerId:window.dragId,bubbles:true})));
    await page.mouse.up(); await paint();
    assert.equal(await current(), levels.find(l => l.id === model.reasoning.defaultEffort).name);
    assert.equal(await writes(), 0);
    assert.deepEqual(await animation(), ['none','none']);

    await page.mouse.move(x(.12),y); await page.mouse.down(); await at(.42);
    await track.evaluate(n => n.releasePointerCapture(window.dragId));
    await page.mouse.move(x(1)+20,y); await page.mouse.up();
    assert.equal(await writes(),0);
    assert.equal(await current(),levels.find(l => l.id === model.reasoning.defaultEffort).name);

    // A different tap commits once, and tapping the same stop performs no write.
    await page.mouse.click(x(.24),y);
    await until(async () => await persisted() === levels[1].id, 'released nearest native step');
    await idle();
    assert.equal(await writes(),1);
    await page.mouse.click(x(1 / (levels.length-1)),y);
    assert.equal(await writes(),1);

    // Keep the first request in flight while two more gestures settle. The newest choice wins.
    await page.evaluate(() => {
      const next = window.fetch;
      window.fetch = async (...args) => {
        if (String(args[0]).endsWith('/session/select-model')) {
          window.fetch = next;
          await new Promise(resolve => { window.releaseEffort = resolve; });
        }
        return next(...args);
      };
    });
    await range.press('End'); await page.waitForFunction(() => typeof window.releaseEffort === 'function');
    await range.press('Home'); await range.press('ArrowRight');
    assert.equal(await current(),levels[1].name);
    await page.evaluate(() => window.releaseEffort());
    await idle();
    assert.equal(await writes(),3);
    assert.equal(await persisted(),levels[1].id);

    // Exercise the browser's actual touchscreen path, including OS cancellation.
    if (engine === 'chromium') {
      const touch = await context.newCDPSession(page);
      const send = (type,points) => touch.send('Input.dispatchTouchEvent',{type,touchPoints:points});
      const point = f => ({x:x(f),y,id:1});
      const before = await writes();
      await send('touchStart',[point(.14)]); await send('touchMove',[point(.48)]); await paint();
      assert.ok(Math.abs(await thumbX()-x(.48))<2);
      await send('touchCancel',[]);
      assert.equal(await writes(),before);
      assert.equal(await current(),levels[1].name);
      await send('touchStart',[point(.14)]); await send('touchMove',[point(.94)]);
      await send('touchStart',[point(.94),{x:x(.2),y,id:2}]); await send('touchEnd',[]);
      assert.equal(await writes(),before);
      await send('touchStart',[point(.14)]); await send('touchMove',[point(.94)]); await send('touchEnd',[]);
      await until(async () => await persisted() === levels.at(-1).id,'touch release persists the peak once');
      await idle(); assert.equal(await writes(),before+1);
      await touch.detach();
    } else { await range.press('End'); await idle(); }
    assert.equal(await current(),levels.at(-1).name);
    assert.equal(await range.getAttribute('aria-valuetext'),levels.at(-1).name);
    assert.deepEqual(await animation(),['effort-glow','effort-stars']);
    // Keyboard focus has its own ring. Restore neutral focus for the visual sample.
    await panel.focus();
    await preview('effort-peak');
    if (process.env.REPLICA_PREVIEW_DIR) {
      // Sample one complete repeat from the same live CSS animations for a visual preview.
      const animations = await page.locator('.effort-fill').evaluateHandle(n => n.getAnimations({subtree:true}));
      const sampleCount = await animations.evaluate(items => items.length);
      if (sampleCount >= 2) {
        const frames = 152;
        for (let i=0;i<frames;i++) {
          await animations.evaluate((items,progress) => {
            const cycle = 2 * Math.max(...items.map(a => a.effect.getTiming().duration));
            for (const a of items) { a.pause(); a.currentTime = progress * cycle; }
          },i / frames);
          await preview('sample-'+String(i).padStart(3,'0'));
        }
      }
      await animations.dispose();
    }
    await page.emulateMedia({reducedMotion:'reduce',colorScheme:'light'}); await paint();
    assert.deepEqual(await animation(),['none','none']);
    assert.match(await page.locator('.effort-fill').evaluate(n=>getComputedStyle(n).backgroundImage),/linear-gradient/);
    await preview('effort-peak-light');
    await el('effort-model').click();
    await el('effort-reset').click();
    await until(async () => await persisted() === model.reasoning.defaultEffort,'restore native default');
    await idle();
    assert.equal(await el('effort-reset').isDisabled(),true);
    await el('effort-model').click(); await el('model-back').click();
    assert.equal(await el('effort-model').evaluate(n=>n===document.activeElement),true);
    await page.mouse.click(4,12); await panel.waitFor({state:'hidden'});
    assert.deepEqual(errors,[]);
    console.log('PASS '+engine+' 紧凑卡和二级列表、连续位置、取消与松手写入、连续选档、真实最高档动效、减少动态效果及原生键盘');
  } finally { await context.close(); await browser.close(); }
});
