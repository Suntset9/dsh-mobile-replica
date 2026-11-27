// 客户端模块不进网络：在 Node 里模拟外层加载器与 react，验证它注册了哪两处、能画出什么。
// 这个文件的意义是「防止外壳里那半张脸静默坏掉」——真机上它坏了只表现为什么都不出现。
import test from 'node:test';
import assert from 'node:assert/strict';

const h = (type, props, ...children) => ({ type, props: props || {}, children });
const hooks = { useState: value => [value, () => {}], useEffect: () => {}, useCallback: fn => fn };
const fakeRequire = name => {
  if (name === 'react') return { createElement: h, Fragment: 'frag', ...hooks };
  throw new Error('意外的 require: ' + name);
};

let entry = null;
globalThis.window = { __ModuleLoader__: { load: spec => { entry = spec; } } };
await import('../lib/client.js?client-test');
delete globalThis.window;

test('客户端模块按外壳约定注册自己', () => {
  assert.equal(entry.id, 'dsh-mobile-replica');
  const mod = entry.factory(fakeRequire);
  assert.deepEqual(mod.inject, ['slots']);
  assert.equal(typeof mod.apply, 'function');
});

test('注册侧边栏行、兜底页与弹窗层，三处都能画', async () => {
  const mod = entry.factory(fakeRequire);
  const registers = [];
  const injected = [];
  const ctx = {
    slots: {
      inject: (name, factory) => { injected.push(name); factory(); },
      register: (options, component) => { registers.push({ options, component }); },
      entries: () => [],
    },
  };
  mod.apply(ctx);

  // 侧边栏一行（排在 Purge 30 后面）+ 兜底主区页 + 弹窗层
  assert.deepEqual(injected.sort(), ['main', 'shell.overlay', 'sidebar.panellist']);
  const nav = registers.find(row => row.options.name === 'sidebar.panellist');
  assert.equal(nav.options.id, 'mobile-replica');
  assert.equal(nav.options.order, 31);
  assert.equal(nav.options.label(), '手机网关');
  const main = registers.find(row => row.options.name === 'main');
  assert.equal(main.options.key, 'mobile-replica');
  const overlay = registers.find(row => row.options.name === 'shell.overlay');
  assert.equal(overlay.options.order, 60);

  // 组件本体：没有数据时也不该抛（真机上抛错就是整块空白 / 弹窗点不开）
  assert.ok(nav.component({}));
  assert.ok(main.component({}));
  // 弹窗默认关着，shell.overlay 这一层应当什么都不画
  assert.equal(overlay.component({}), null);
});

