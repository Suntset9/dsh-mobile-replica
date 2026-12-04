import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function checkProjectFolders({root, base, phone, pair}) {
  const parent = join(root, 'repositories'), first = join(parent, 'main');
  const left = join(parent, 'alpha', 'service'), right = join(parent, 'beta', 'service');
  await Promise.all([first, left, right].map(path => mkdir(path, {recursive:true})));
  const {workspace} = await phone.call('workspace/register', {path:first});
  const roots = async () => (await phone.workspaces()).items.find(p => p.id === workspace.workspaceId).roots;
  const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
  const engine = process.env.REPLICA_BROWSER_ENGINE || 'webkit';
  const browser = await pw[engine].launch({headless:true,
    ...(engine === 'chromium' && process.env.REPLICA_BROWSER_PATH ? {executablePath:process.env.REPLICA_BROWSER_PATH} : {})});
  try {
    const context = await browser.newContext(engine === 'webkit' ? {...pw.devices['iPhone 13'], locale:'zh-CN'} : {viewport:{width:1200,height:820},locale:'zh-CN'});
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(10000); page.on('pageerror', e => errors.push(e.message));
    await page.goto(base + '/m/');
    await page.locator('#code').fill((await pair()).code); await page.locator('#connect').click();
    await page.locator('#chat').waitFor();
    const button = (name, within = page) => within.getByRole('button', {name, exact:true});
    const picker = page.locator('#workspace-add'), sheet = page.locator('#sheet');
    const openMenu = async (title='main') => {
      if (!await page.locator('#drawer').evaluate(drawer => drawer.open)) await page.locator('#menu').click();
      await button(title + '的工作区操作').click(); await button('管理项目', sheet).click();
    };
    const edit = async () => {
      await openMenu(); await sheet.getByRole('button',{name:/^编辑项目目录/}).click();
      await picker.getByRole('checkbox',{name:'选择 '+first,exact:true}).waitFor();
    };
    const choose = (path) => picker.getByRole('checkbox',{name:'选择 '+path,exact:true});
    const upToParent = () => button('repositories', page.locator('#workspace-crumbs')).click();
    const addSibling = async group => {
      await button('打开 '+group, picker).click();
      await choose(join(parent,group,'service')).check(); await upToParent();
    };
    await edit();
    assert.equal(await button('保存',picker).isDisabled(),true);
    await choose(first).uncheck(); assert.equal(await button('保存',picker).isDisabled(),true);
    await addSibling('alpha'); await button('取消',picker).click();
    assert.deepEqual(await roots(),[first]);
    await edit(); await addSibling('alpha'); await addSibling('beta');
    assert.deepEqual(await page.locator('#workspace-selected small').allTextContents(),[first,left,right]);
    await button('浏览已选目录 '+right,picker).click();
    await page.waitForFunction(path => document.querySelector('#workspace-crumbs [aria-current]')?.title === path, right);
    assert.equal(await page.locator('#workspace-current-check').isChecked(),true);
    await button('浏览已选目录 '+first,picker).click();
    await upToParent(); await choose(first).waitFor();
    await button('上移 '+right,picker).click();
    if (process.env.REPLICA_PREVIEW_DIR) await picker.screenshot({path:join(process.env.REPLICA_PREVIEW_DIR,'project-folders-'+engine+'.png')});
    await button('保存',picker).click(); await picker.waitFor({state:'hidden'});
    assert.deepEqual(await roots(),[first,right,left]);
    await edit();
    await button('移除 '+left,picker).click();
    await phone.call('codex/project-roots',{workspaceId:workspace.workspaceId,roots:[left,first]});
    await button('保存',picker).click();
    await picker.getByText(/另一端修改了项目/).waitFor();
    assert.deepEqual(await roots(),[left,first]); await button('取消',picker).click();
    await openMenu(); await button('新建独立项目',sheet).click();
    await page.locator('#workspace-edit').click();
    await page.locator('#workspace-path').fill(parent); await button('前往',picker).click();
    await button('alpha',picker).waitFor(); await button('新建文件夹',picker).click();
    await page.locator('#workspace-folder-name').fill('独立项目'); await button('创建',picker).click();
    await page.locator('#workspace-crumbs [aria-current]').getByText('独立项目').waitFor();
    await button('添加项目',picker).click(); await picker.waitFor({state:'hidden'});
    await openMenu('独立项目');
    assert.deepEqual((await phone.workspaces()).items.find(p=>p.name==='独立项目').roots,[join(parent,'独立项目')]);
    assert.deepEqual(await roots(),[left,first]); assert.deepEqual(errors,[]);
    console.log('PASS '+engine+' 独立 Codex 网关：逐项勾选、跨层同名目录、排序、取消、保存、冲突和新建独立项目');
  } finally { await browser.close(); }
}
