import assert from 'node:assert/strict';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withPhoneHost, until } from './phone-host-fixture.js';

const browsers = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
await withPhoneHost(async ({ client, store, base, registry, root }) => {
  const parent = join(root,'团队空间','工作项目'), project = join(parent,'手机 项目'), alias = join(parent,'项目别名');
  await mkdir(parent,{recursive:true});
  for (const name of ['产品设计','移动应用','技术文档','.hidden','目录分页']) await mkdir(join(parent,name));
  const pages = Array.from({length:82}, (_,i)=>'folder-'+String(i).padStart(2,'0'));
  await Promise.all(pages.map(n => mkdir(join(parent,'目录分页',n))));
  await writeFile(join(parent,'普通文件.txt'),'保留');
  await mkdir(join(parent,'产品设计','迭代','资料'),{recursive:true});
  const initial = await readFile(registry,'utf8');
  const {folders}=await client.call('workspace/directories',{path:parent});
  assert.ok(folders.some(folder=>folder.name==='移动应用'));
  await client.call('device/restrict',{tier:'standard'});
  for (const op of ['workspace/directories','workspace/create-directory'])
    await assert.rejects(client.call(op,{path:parent,name:'未授权'}),{status:403});
  await assert.rejects(stat(join(parent,'未授权')),{code:'ENOENT'});
  const browser = await browsers[engine].launch({headless:true,...(engine==='chromium' ? {executablePath:process.env.REPLICA_BROWSER_PATH} : {})});
  const context = await browser.newContext({...browsers.devices['iPhone 13'],viewport:{width:390,height:844},locale:'zh-CN',deviceScaleFactor:1});
  try {
    const page = await context.newPage(), errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    const el = n=>page.locator('#workspace-'+n), picker=el('add'), drawer=page.locator('#drawer');
    const at = async path => {
      await until(async()=>await el('crumbs').locator('[aria-current]').getAttribute('title')===path && await el('use').isEnabled(),'opened '+path);
    };
    const row = name=>el('folders').getByRole('button',{name,exact:true});
    const go = async path => {
      if (!await el('location').isVisible()) await el('edit').click();
      await el('path').fill(path); await el('location').getByRole('button',{name:'前往'}).click();
    };
    const screenshot = async name=>{
      if (process.env.REPLICA_PREVIEW_DIR) await picker.screenshot({path:join(process.env.REPLICA_PREVIEW_DIR,name+'.png'),animations:'disabled'});
    };
    await page.goto(base+'/m/'); await page.locator('#code').fill(store.invite()); await page.locator('#connect').click();
    await page.locator('#menu').click();
    const mobile = store.devices().find(d=>d.id!==client.device.id);
    assert.equal(mobile.tier,'full');
    store.setTier(mobile.id,'standard');
    await drawer.getByRole('button',{name:'添加工作区',exact:true}).click();
    await picker.getByText(/完整管理/).waitFor();
    assert.equal(await el('new-folder').isVisible(),false);
    assert.equal(await readFile(registry,'utf8'),initial);
    store.setTier(mobile.id,'full'); await el('add-retry').click();
    await at('/'); assert.equal(await el('path').isVisible(),false);
    await el('home').click(); await at(homedir());
    await el('crumbs').getByRole('button',{name:'根目录'}).click(); await at('/');
    await go(parent); await at(parent);
    assert.equal(await row('普通文件.txt').count(),0);
    assert.equal(await row('.hidden').count(),0);
    await el('hidden').click(); await row('.hidden').waitFor();
    assert.equal(await el('hidden').getAttribute('aria-pressed'),'true');
    await el('hidden').click(); await row('.hidden').waitFor({state:'detached'});
    await row('移动应用').click(); await at(join(parent,'移动应用'));
    await el('empty').waitFor(); await el('crumbs').getByRole('button',{name:'工作项目'}).click(); await at(parent);
    await screenshot('workspace-chooser');
    await go(join(parent,'产品设计','迭代','资料')); await at(join(parent,'产品设计','迭代','资料'));
    const parents = el('crumbs').getByRole('button',{name:'更多上级目录'});
    await parents.click(); await el('ancestors').getByRole('button',{name:'工作项目'}).waitFor();
    await page.keyboard.press('Escape'); assert.equal(await el('ancestors').isVisible(),false);
    await parents.click(); await el('ancestors').getByRole('button',{name:'工作项目'}).click(); await at(parent);
    await row('目录分页').click(); await at(join(parent,'目录分页'));
    assert.equal(await el('folders').getByRole('button').count(),80);
    await el('more').click(); await row('folder-81').waitFor(); assert.equal(await el('folders').getByRole('button').count(),82);
    for (const width of [320,390,430]) {
      await page.setViewportSize({width,height:400});
      const inside = await picker.evaluate(n=>{
        const rect=n.getBoundingClientRect(), list=n.querySelector('#workspace-scroll').getBoundingClientRect();
        const footer=n.querySelector('footer').getBoundingClientRect();
        return n.scrollWidth<=n.clientWidth+1 && rect.left>=-1 && rect.right<=innerWidth+1 &&
          list.height>20 && list.bottom<=footer.top+1 && footer.bottom<=innerHeight+1;
      }); assert.ok(inside,'fixed controls fit '+width);
    }
    await page.setViewportSize({width:390,height:844});
    await el('crumbs').getByRole('button',{name:'工作项目'}).click(); await at(parent);
    await el('new-folder').click(); await el('folder-name').fill('移动应用'); await el('create-submit').click();
    await el('add-status').getByText(/同名/).waitFor(); assert.equal(await el('use').isEnabled(),false);
    await el('folder-name').fill('手机 项目'); await el('create-submit').click(); await at(project);
    assert.ok((await stat(project)).isDirectory());
    assert.equal(await readFile(registry,'utf8'),initial);
    await el('add-close').click(); await picker.waitFor({state:'hidden'});
    assert.equal(await readFile(registry,'utf8'),initial);
    await drawer.locator('#ws-pick').click(); await page.locator('#sheet-list').getByRole('button',{name:'添加工作区',exact:true}).click();
    await at('/');
    await go(join(parent,'missing')); await el('add-status').getByText(/找不到/).waitFor();
    assert.equal(await el('use').isEnabled(),false);
    await go(project); await at(project); await el('use').click();
    await until(async()=>!await picker.isVisible() && (await page.locator('#ws-label').textContent())==='手机 项目','registered and selected');
    const saved = (await client.workspaces()).items.find(v=>v.path===project); assert.ok(saved?.id);
    await symlink(project,alias); await drawer.locator('#ws-add').click(); await at('/');
    await go(alias); await at(project); await el('use').click(); await picker.waitFor({state:'hidden'});
    assert.equal((await client.workspaces()).items.filter(v=>v.path===project).length,1);
    await page.reload(); await page.locator('#menu').click();
    await until(async()=>(await page.locator('#ws-label').textContent())==='手机 项目','selection after reload');
    await drawer.locator('#new').click();
    await drawer.waitFor({state:'hidden'});
    assert.equal((await client.workspaces()).items.find(v=>v.id===saved.id)?.sessionIds.length,0);
    await page.locator('#text').fill('在所选工作区发送第一条消息'); await page.locator('#send').click();
    await until(async()=>(await client.workspaces()).items.find(v=>v.id===saved.id)?.sessionIds[0],'new session in created workspace');
    assert.equal(await drawer.getByRole('button',{name:'上传文件到工作区',includeHidden:true}).count(),0);
    await page.locator('#plus').tap();
    const [chooser]=await Promise.all([page.waitForEvent('filechooser'),page.getByRole('button',{name:'上传文件到工作区',exact:true}).tap()]);
    const uploaded=page.waitForResponse(r=>r.url().endsWith('/upload/finish') && r.ok());
    await chooser.setFiles({name:'mobile.txt',mimeType:'text/plain',buffer:Buffer.from('upload to new directory')});
    await uploaded; assert.equal(await readFile(join(project,'mobile.txt'),'utf8'),'upload to new directory');
    assert.deepEqual(errors,[]);
    console.log('PASS '+engine+' 根目录、主目录、面包屑、手动路径、隐藏目录、分页、窄屏、权限、创建和取消、登记复用、会话与上传');
  } finally { await context.close(); await browser.close(); }
});
