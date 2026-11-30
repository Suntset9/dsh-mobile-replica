// 客户端模块不进网络：在 Node 里模拟外层加载器与 react，验证它注册的入口和界面。
// 这个文件的意义是「防止外壳里那半张脸静默坏掉」——真机上它坏了只表现为什么都不出现。
import test from 'node:test';
import assert from 'node:assert/strict';

const h = (type, props, ...children) => ({ type, props: props || {}, children });
const hooks = { useState: value => [value, () => {}], useEffect: () => {}, useRef: value => ({current:value}) };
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

test('侧边栏直接选择网关主页面，宿主继续管理导航', () => {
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

  assert.deepEqual(injected.sort(), ['main', 'plugins.detail.actions', 'shell.overlay', 'sidebar.panellist']);
  assert.equal(registers.find(row => row.options.name === 'shell.overlay').options.id, 'dsh-mobile-replica-release-notice');
  const details = registers.find(row => row.options.name === 'plugins.detail.actions');
  assert.equal(details.component({subject:{kind:'bundle',pkg:{name:'another-plugin'}}}),null);
  assert.ok(details.component({subject:{kind:'bundle',pkg:{name:'dsh-mobile-replica'}}}));
  const nav = registers.find(row => row.options.name === 'sidebar.panellist');
  assert.equal(nav.options.id, 'mobile-replica');
  assert.equal(nav.options.order, 31);
  assert.equal(nav.options.label(), '手机网关');
  const main = registers.find(row => row.options.name === 'main');
  assert.equal(main.options.key, 'mobile-replica');
  assert.ok(nav.component({}));
  const page = main.component({});
  assert.equal(page.props.className, 'dsh-gateway-frame');
  assert.ok(page.children.some(child => child?.props.className === 'dsh-gateway'));
});

