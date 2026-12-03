// Exercise the sidebar registered by the installed plugin in the real Harness shell.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import jsQR from 'jsqr';
import { setTimeout as delay } from 'node:timers/promises';
import { MobileClient } from '../public/client.js';
import { createStore } from '../lib/store.js';
import { stateRoot } from '../lib/paths.js';
import { localModel } from './local-model.js';

const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const { PNG } = createRequire(import.meta.resolve('qrcode'))('pngjs');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
const repo = fileURLToPath(new URL('..', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-gateway-page-')));
const home = join(root, 'home'), workspace = join(root, 'Workspace');
const profile = join(home, 'profiles', 'gateway-ui'), modules = join(profile, 'node_modules');
const feed = join(root, 'release-feed.json');
const installed = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')).version;
const version = installed.split('.').map(Number);
const next = [version[0], version[1], version[2]+1].join('.');
const newer = [version[0], version[1], version[2]+2].join('.');
const publish = tag => writeFile(feed, JSON.stringify(tag && 'v'+tag));
const sessionTitle = '网关界面验收会话';
const previousRestart = '安装已完成，重新打开 DeepSeek Harness 后生效';
let child, exited, browser, page;
let output = '';
const model = await localModel();

try {
  for (const dir of [workspace, modules, join(home, 'storages'), join(root,'updates')]) await mkdir(dir, {recursive:true});
  await symlink(profile, join(home,'profiles','desktop'), 'junction');
  await symlink(repo, join(modules, 'dsh-mobile-replica'), 'junction');
  // The earlier plugin update requested a restart. Harness then installed this newer build itself.
  await writeFile(join(root,'updates','status.json'), JSON.stringify({
    phase:'restart', previous:'0.24.2', target:'0.24.3', log:['已安装 v0.24.3',previousRestart],
  }));
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'gateway-ui-fixture', private: true, dependencies:{'dsh-mobile-replica':'file:'+repo},
    dsh: {profile: {bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-mobile-replica']}},
  }));
  const timestamp = new Date().toISOString();
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: {name:'workspace', version:2}, global:{initialized:true, defaultWorkspaceId:'test', workspaceIds:['test']},
    tables:{workspaces:{test:{path:workspace, title:'Workspace', sessionIds:[], createdAt:timestamp, updatedAt:timestamp}}},
  }));
  const cli = process.env.REPLICA_DSH_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
  const patch = join(root, 'release-fixture.patch.yml');
  await writeFile(patch, JSON.stringify([{insert:[{id:'test-release-feed',name:join(repo,'test','release-feed-fixture.js')}]}]));
  await publish(next);
  child = spawn(cli, ['--profile','gateway-ui','--patch',patch,'--no-open','--host','127.0.0.1','--port','0'], {
    cwd:workspace, env:{...process.env,
      ...(process.env.REPLICA_TEST_CODEX_CONTROL ? {HOME:root,USERPROFILE:root,DSH_CODEX_MOBILE_DATA:join(root,'codex-data')} : {}),
      DSH_PROFILE:'desktop', DSH_HOME:home, REPLICA_DATA:root, REPLICA_TEST_RELEASE_FEED:feed, REPLICA_DISCOVERY:'off', REPLICA_VERBOSE:'1',
      DEEPSEEK_API_KEY:'fixture-only', DEEPSEEK_BASE_URL:model.url, DSH_TELEMETRY_DISABLED:'1'},
    stdio:['ignore','pipe','pipe'],
  });
  exited = once(child, 'exit');
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-20000); });
  let entry;
  for (let i = 0; i < 240 && !entry; i++) {
    if (child.exitCode !== null) throw new Error('隔离 Harness 启动失败');
    entry = output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_%.-]+)/)?.[1];
    if (!entry) await delay(100);
  }
  assert.ok(entry, '隔离 Harness 生成了自己的浏览器入口');
  const base = new URL(entry).origin;
  const store = await createStore(stateRoot(home), {workspace});
  const client = new MobileClient(base);
  MobileClient.deviceName = () => 'Mac · Chrome';
  await client.pair(store.invite());
  // The web listener starts before the host's session controller has finished loading.
  let chat;
  const requestId = crypto.randomUUID();
  for (let attempt = 0; !chat; attempt++) {
    try { chat = await client.newSession(workspace, requestId); }
    catch (error) {
      if (error.status !== 502 || attempt >= 40) throw error;
      await delay(250);
    }
  }
  const reply = '本地联调已收到消息。';
  await client.send(chat.id, sessionTitle, crypto.randomUUID());
  const deadline = Date.now() + 15000;
  while (!(await client.messages(chat.id)).messages.some(message => message.text === reply)) {
    assert.ok(Date.now() < deadline, '本地模型完成了验收会话');
    await delay(150);
  }
  await client.rename(chat.id, sessionTitle);
  browser = await pw[engine].launch({headless:true, ...(engine === 'chromium' && process.env.REPLICA_BROWSER_PATH
    ? {executablePath:process.env.REPLICA_BROWSER_PATH} : {})});
  page = await browser.newPage({viewport:{width:1180,height:880},locale:'zh-CN'});
  page.setDefaultTimeout(9000);
  const installs = [];
  // Desktop can deliver its plugin bundle and panel API while a standalone web asset fails.
  const separateAssets = [];
  const standaloneAssets = /\/m\/(?:settings\.(?:css|js)|whale\.svg)(?:\?|$)/;
  await page.route(standaloneAssets, route => {
    separateAssets.push(new URL(route.request().url()).pathname);
    return route.abort('failed');
  });
  await page.route('**/m/panel/update', route => {
    installs.push(route.request().postDataJSON().version);
    return route.fulfill({status:202,json:{phase:'starting'}});
  });
  await page.goto(entry);
  const nav = page.getByText('手机网关',{exact:true}).first();
  await nav.waitFor();
  const whale = page.locator('.dsh-gateway-nav-icon svg path');
  await whale.waitFor();
  for (const colorScheme of ['light','dark']) {
    await page.emulateMedia({colorScheme});
    assert.ok(await whale.evaluate(path => {
      const bounds = path.getBoundingClientRect();
      return bounds.width > 10 && bounds.height > 10 && getComputedStyle(path).fill === getComputedStyle(path).color &&
        path.isPointInFill(new DOMPoint(20,25)) && !path.isPointInFill(new DOMPoint(0,0));
    }), colorScheme+' sidebar draws the whale silhouette in the current text color');
  }
  await page.emulateMedia({colorScheme:'light'});
  const welcome = page.getByRole('dialog').filter({hasText:'预览版说明'});
  if (await welcome.waitFor({timeout:2000}).then(() => true, () => false)) {
    await welcome.getByRole('button', {name:'继续', exact:true}).click();
  }
  const sidebarChat = page.getByText(sessionTitle,{exact:true}).first();
  if (!(await sidebarChat.isVisible())) {
    const workspaceRow = page.getByText('Workspace',{exact:true}).first();
    if (await workspaceRow.isVisible()) await workspaceRow.click();
  }
  await sidebarChat.click();
  await page.getByText(reply,{exact:true}).first().waitFor();
  const notice = page.getByRole('complementary',{name:'手机网关更新'});
  const editor = page.locator('[contenteditable="true"]:visible, textarea:visible').last();
  await editor.fill('保持这段未发送的草稿');
  await notice.getByRole('button',{name:'安装 v'+next}).waitFor({timeout:45000});
  const noticePosition = await notice.evaluate(el => getComputedStyle(el).position);
  assert.ok(await editor.evaluate(el => el === document.activeElement && (el.value || el.textContent).includes('未发送的草稿')));
  assert.deepEqual(installs, []);
  assert.equal((await readFile(feed+'.checks','utf8')).trim(), 'check');
  await notice.getByRole('button',{name:'略过此版'}).click();
  await notice.waitFor({state:'detached'});
  assert.ok((await (await fetch(base+'/m/panel/release/notice')).json()).dismissed);
  await page.route('**/m/panel/status', route => route.fulfill({
    status:503, contentType:'text/plain', body:'Restarting',
  }), {times:1});
  await nav.click();
  const main = page.locator('.dsh-gateway-frame');
  await main.getByRole('heading',{name:'手机网关',exact:true}).or(main.getByRole('alert')).first().waitFor();
  assert.ok(await main.getByRole('heading',{name:'手机网关',exact:true}).isVisible(),
    'Gateway view unavailable; update notice position='+noticePosition+'; separate requests='+separateAssets.join(','));
  assert.equal(noticePosition,'fixed');
  await main.getByRole('alert').filter({hasText:'HTTP 503'}).waitFor();
  await main.getByRole('button',{name:'生成配对码'}).waitFor();
  await page.waitForFunction(() => !document.querySelector('.dsh-gateway [data-field="gen"]').disabled);
  assert.equal(await main.getByRole('alert').filter({hasText:'HTTP 503'}).isVisible(),false);
  await main.getByRole('heading',{name:'手机网关',exact:true}).waitFor();
  await main.getByRole('link',{name:'有新版 v'+next}).waitFor();
  if(process.env.REPLICA_TEST_CODEX_CONTROL){
    const panel=main.locator('[data-field="codex-section"]');
    const status=panel.locator('[data-field="codex-state"]');
    await panel.getByRole('link',{name:'打开 Codex 网关'}).waitFor({timeout:60000});
    await panel.getByRole('button',{name:'停止托管'}).click();
    await status.filter({hasText:'已停止随 Harness 启动'}).waitFor();
    await panel.getByRole('button',{name:'启动服务'}).click();
    await status.filter({hasText:'Codex 服务运行中'}).waitFor({timeout:60000});
    console.log('Harness desktop gateway: bundled Codex visible, stop and start applied through the local panel.');
  }
  const manual = main.getByRole('button',{name:'检查更新'});
  await publish(null);
  await manual.click(); await main.getByText('无法检查 GitHub，请稍后重试').waitFor();
  await page.route('**/m/panel/release?force=1', route => route.fulfill({json:{
    installed,latest:next,available:true,unavailable:true,offlineReady:true,
  }}),{times:1});
  await manual.click();
  await main.getByText('无法连接 GitHub，本机已验证 v'+next+' 的安装包').waitFor();
  assert.deepEqual(installs,[]);
  await main.getByRole('button',{name:'安装缓存版本 v'+next}).click();
  await page.waitForFunction(() => !document.querySelector('.dsh-gateway [data-field="update"]').disabled);
  assert.equal(installs.pop(),next);
  await publish(installed);
  await manual.click(); await main.getByText('当前 v'+installed+'，没有可用更新').waitFor();
  assert.equal(await main.locator('[data-field="update-state"]').textContent(),'');
  assert.equal(await main.getByText(previousRestart,{exact:false}).isVisible(),false);
  const history = main.getByText('更新历史',{exact:true});
  await history.click();
  assert.ok((await main.locator('[data-field="update-log"]').innerText()).includes(previousRestart));
  await history.click();
  await page.route('**/m/panel/status', async route => {
    const response = await route.fetch();
    return route.fulfill({response, json:{...await response.json(), network:{status:'隧道已断开，正在重连'}}});
  }, {times:1});
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const waiting = main.getByRole('button',{name:'等待公网连接'});
  await waiting.waitFor();
  assert.ok(await waiting.isDisabled());
  await main.getByRole('button',{name:'生成配对码'}).waitFor();
  assert.ok(await main.getByRole('button',{name:'生成配对码'}).isEnabled());
  await publish(newer);
  await manual.click(); await main.getByText('发现新版 v'+newer).waitFor();
  assert.ok(await main.getByRole('button',{name:'安装 v'+newer}).isEnabled());
  await notice.getByRole('button',{name:'安装 v'+newer}).waitFor();
  assert.deepEqual(installs, []);
  await sidebarChat.click();
  await page.getByText(reply,{exact:true}).first().waitFor();
  await notice.getByRole('button',{name:'安装 v'+newer}).click();
  await notice.getByText(/已提交安装/).waitFor();
  assert.deepEqual(installs, [newer]);
  // Reflect the updater's two non-interactive phases in the chat, preserving editor focus.
  const noticeApi = '**/m/panel/release/notice';
  let update = {phase:'installing', message:'正在通过桌面插件管理器安装'};
  await page.route(noticeApi, async route => {
    const response = await route.fetch();
    return route.fulfill({response, json:{...await response.json(), update}});
  });
  const refreshNotice = () => page.evaluate(() => window.dispatchEvent(new Event('dsh-mobile-replica:release')));
  await editor.focus();
  await refreshNotice();
  await notice.getByText('正在更新手机网关 v'+newer).waitFor();
  assert.equal(await notice.getByRole('button').count(),0);
  assert.ok(await editor.evaluate(el => el === document.activeElement));
  update = {phase:'restart', message:'安装已完成，重新打开 DeepSeek Harness 后生效'};
  await refreshNotice();
  await notice.getByText(update.message).waitFor();
  assert.equal(await notice.getByRole('button').count(),0);
  await page.unroute(noticeApi);
  await refreshNotice();
  await notice.getByRole('button',{name:'略过此版'}).click();
  await notice.waitFor({state:'detached'});
  await nav.click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  // Some desktop shells disallow data: images. Test the pixels a phone camera sees.
  await page.evaluate(() => {
    const policy = document.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "img-src 'self'";
    document.head.append(policy);
  });
  await main.getByRole('button',{name:'生成配对码'}).click();
  await main.locator('[data-field="pair-result"]').waitFor({state:'visible'});
  const ticket = await main.locator('[data-field="code"]').textContent();
  const pixels = PNG.sync.read(await main.getByRole('img',{name:'这台电脑的配对二维码'}).screenshot());
  const decoded = jsQR(new Uint8ClampedArray(pixels.data),pixels.width,pixels.height);
  assert.ok(decoded,'A phone can decode the QR on screen with data images blocked');
  assert.ok(new URLSearchParams(new URL(decoded.data).hash.slice(1)).get('pair') === ticket);
  const phone = new MobileClient(base);
  MobileClient.deviceName = () => 'iPhone · Safari';
  await phone.pair(ticket);
  await page.route('**/m/panel/pair', async route => {
    const response = await route.fetch();
    return route.fulfill({response,json:{...await response.json(),svg:'<invalid/>'}});
  }, {times:1});
  await main.getByRole('button',{name:'重新生成'}).click();
  await main.locator('[data-field="manual"][open]').waitFor();
  assert.equal(await main.getByRole('img',{name:'这台电脑的配对二维码'}).count(),0);
  assert.ok((await main.locator('[data-field="code"]').textContent()) !== ticket);
  const row = main.locator('.gw-device').filter({hasText:phone.device.id.slice(0,8)});
  const select = row.getByRole('combobox');
  assert.equal(await select.inputValue(),'full');
  assert.equal((await phone.call('device/access')).tier,'full');
  async function chooseTier(tier) {
    await select.selectOption(tier);
    await page.waitForFunction(async ({id, tier}) => {
      const {devices} = await (await fetch('/m/panel/status')).json();
      return devices.find(device => device.id === id)?.tier === tier;
    }, {id:phone.device.id, tier});
    assert.equal(store.device(phone.device.id).tier, tier);
  }
  await chooseTier('approve');
  await row.getByRole('button',{name:'撤销',exact:true}).click();
  await row.getByRole('button',{name:'取消'}).click();
  assert.ok(store.device(phone.device.id));
  await sidebarChat.click();
  await main.waitFor({state:'detached'});
  await page.getByText(reply,{exact:true}).first().waitFor();
  await nav.click();
  await select.waitFor();
  assert.equal(await select.inputValue(),'approve');
  assert.equal(await main.locator('[data-field="pair-result"]').isVisible(),false);
  await page.route('**/m/panel/access', route => route.fulfill({
    status: 503, contentType: 'application/json', body: JSON.stringify({error:'测试保存失败'}),
  }), {times:1});
  await select.selectOption('readonly');
  await row.getByRole('alert').waitFor();
  assert.equal(await select.inputValue(),'approve');
  assert.equal(store.device(phone.device.id).tier,'approve');
  await chooseTier('standard');
  await chooseTier('approve');
  if (await page.evaluate(() => CSS.supports('appearance','base-select'))) {
    await select.click();
    assert.ok(await select.evaluate(el => el.matches(':open')));
    assert.equal(await select.locator('option:checked').textContent(), '只读与审批');
    if (process.env.REPLICA_PICKER_SCREENSHOT) await page.screenshot({path:process.env.REPLICA_PICKER_SCREENSHOT});
    await page.keyboard.press('Escape');
    assert.ok(await select.evaluate(el => !el.matches(':open') && el === document.activeElement));
  }
  if (process.env.REPLICA_GATEWAY_SCREENSHOT) await page.screenshot({path:process.env.REPLICA_GATEWAY_SCREENSHOT});
  await page.getByText('插件',{exact:true}).first().click();
  await page.locator('[data-plugin-package="dsh-mobile-replica"]').click();
  const detail = page.locator('[data-plugin-detail="dsh-mobile-replica"]');
  const release = detail.getByRole('link',{name:'有新版 v'+newer});
  await release.waitFor();
  assert.equal(await release.getAttribute('href'),'https://github.com/Suntset9/dsh-mobile-replica/releases/latest');
  await detail.getByRole('button',{name:'安装 v'+newer}).click();
  await detail.getByRole('status').getByText(/已提交/).waitFor();
  assert.deepEqual(installs,[newer,newer]);
  assert.ok((await detail.innerText()).includes('在 iPhone 上查看和继续 DeepSeek Harness 桌面会话。'));
  assert.deepEqual(separateAssets, [], 'The native desktop view and notice use the installed client bundle');
  await page.unroute(standaloneAssets);
  await page.goto(base+'/m/settings.html');
  const standalone = page.locator('[data-standalone-gateway]');
  const selectedRow = standalone.locator('.gw-device').filter({hasText:phone.device.id.slice(0,8)});
  await selectedRow.getByRole('combobox').waitFor();
  for (const scheme of ['light','dark']) {
    await page.emulateMedia({colorScheme:scheme});
    await page.setViewportSize({width:360,height:640});
    assert.ok(await standalone.evaluate(el=>el.scrollWidth <= el.clientWidth+1));
    assert.ok(await selectedRow.locator('.gw-compact-label').isVisible());
    assert.ok(await selectedRow.getByRole('combobox').evaluate(el=>el.getBoundingClientRect().height>=32));
  }
  await selectedRow.getByRole('button',{name:'撤销',exact:true}).click();
  await selectedRow.getByRole('button',{name:'确认撤销'}).click();
  await selectedRow.waitFor({state:'detached'});
  assert.ok(!store.device(phone.device.id));
  assert.ok(store.device(client.device.id));
  console.log('PASS',engine,'real Harness background check while chatting, draft focus, version dismissal, manual check/retry and explicit install; pairing, permissions, narrow and dark settings');
} catch (error) {
  if (page) console.error('Host dialogs / sections', await page.locator('[role="dialog"], .dsh-gateway h1, .gw-error:not([hidden])')
    .allTextContents().catch(() => []));
  if (page && error.message?.includes('data-plugin-package')) console.error((await page.locator('body').innerText()).slice(-1400));
  const reason = [...new Set(output.split('\n').filter(line => /error|invalid|failed|\[E\]/i.test(line) && !line.includes('?token=')))].slice(0, 16);
  if (reason.length) console.error(reason.join('\n'));
  throw error;
} finally {
  await browser?.close();
  if (child && child.exitCode===null && child.signalCode===null) {child.kill('SIGTERM'); await exited;}
  model.server.closeAllConnections();
  await new Promise(resolve => model.server.close(resolve));
  await rm(root,{recursive:true,force:true});
}
