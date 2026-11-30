// Exercise the sidebar registered by the installed plugin in the real Harness shell.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { MobileClient } from '../public/client.js';
import { createStore } from '../lib/store.js';
import { stateRoot } from '../lib/paths.js';
import { localModel } from './local-model.js';

const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
const repo = fileURLToPath(new URL('..', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-gateway-page-')));
const home = join(root, 'home'), workspace = join(root, 'Workspace');
const profile = join(home, 'profiles', 'gateway-ui'), modules = join(profile, 'node_modules');
const sessionTitle = '网关界面验收会话';
let child, exited, browser, page;
let output = '';
const model = await localModel();

try {
  for (const dir of [workspace, modules, join(home, 'storages')]) await mkdir(dir, {recursive:true});
  await symlink(repo, join(modules, 'dsh-mobile-replica'), 'junction');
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
  child = spawn(cli, ['--profile','gateway-ui','--no-open','--host','127.0.0.1','--port','0'], {
    cwd:workspace, env:{...process.env, DSH_HOME:home, REPLICA_DATA:root, REPLICA_DISCOVERY:'off', REPLICA_VERBOSE:'1',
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
  await page.route('**/m/panel/release', route => route.fulfill({json:{installed:'0.24.0',latest:'0.24.1',available:true,canUpdate:true}}));
  await page.goto(entry);
  const nav = page.getByText('手机网关',{exact:true}).first();
  await nav.waitFor();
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
  await nav.click();
  const main = page.locator('.dsh-gateway-frame');
  await main.getByRole('heading',{name:'手机网关',exact:true}).waitFor();
  await main.getByRole('link',{name:'有新版 v0.24.1'}).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await main.getByRole('button',{name:'生成配对码'}).click();
  await main.locator('[data-field="pair-result"]').waitFor({state:'visible'});
  const ticket = await main.locator('[data-field="code"]').textContent();
  const phone = new MobileClient(base);
  MobileClient.deviceName = () => 'iPhone · Safari';
  await phone.pair(ticket);
  const row = main.locator('.gw-device').filter({hasText:phone.device.id.slice(0,8)});
  const select = row.getByRole('combobox');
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
  const release = detail.getByRole('link',{name:'有新版 v0.24.1'});
  await release.waitFor();
  assert.equal(await release.getAttribute('href'),'https://github.com/Suntset9/dsh-mobile-replica/releases/latest');
  let requested;
  await page.route('**/m/panel/update',route=>{
    requested=route.request().postDataJSON().version;
    return route.fulfill({status:202,json:{phase:'starting'}});
  });
  await detail.getByRole('button',{name:'安装 v0.24.1'}).click();
  await detail.getByRole('status').getByText(/已提交/).waitFor();
  assert.equal(requested,'0.24.1');
  assert.ok((await detail.innerText()).includes('在 iPhone 上查看和继续 DeepSeek Harness 桌面会话。'));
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
  console.log('PASS',engine,'real Harness sidebar, inline pairing, tier persistence, cancel/revoke, return to chat, narrow and dark settings');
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
