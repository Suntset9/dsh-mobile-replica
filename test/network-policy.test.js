import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isPublicIPv4, resolvePublic } from '../lib/extension-requests.js';
import { isPushEndpoint, createPush } from '../lib/push.js';
import { localPanelOrigin } from '../lib/gateway.js';
import { dshAdapter } from '../lib/dsh.js';
import { inject } from '../lib/plugin.js';

test('管理面板识别本机浏览器与桌面外壳的来源', () => {
  const host = '127.0.0.1:4321';
  assert.ok(localPanelOrigin({host}));
  assert.ok(localPanelOrigin({host,origin:'dsh-app://app'}));
  assert.ok(localPanelOrigin({host,origin:'http://'+host}));
  assert.equal(localPanelOrigin({host,origin:'https://another.example'}),false);
  assert.equal(localPanelOrigin({host:'mobile.example'}),false);
});

test('自有索引与扩展统一校验 DNS 返回的全部 IPv4 地址',async () => {
  assert.ok(isPublicIPv4('1.1.1.1'));
  for (const ip of ['127.0.0.1','10.1.2.3','100.64.1.1','169.254.1.1','192.0.2.1','198.51.100.2','203.0.113.3','224.0.0.1'])
    assert.equal(isPublicIPv4(ip),false);
  const url = new URL('https://market.example/index.json'), signal = AbortSignal.timeout(1000);
  const publicAnswer = {address:'1.1.1.1',family:4};
  assert.deepEqual(await resolvePublic(url,signal,async()=>[publicAnswer]),publicAnswer);
  await assert.rejects(resolvePublic(url,signal,async()=>[publicAnswer,{address:'192.168.0.5',family:4}]),{status:403});
});

test('推送按设备限额并允许同订阅续订', t => {
  const root=mkdtempSync(join(tmpdir(),'replica-subscriptions-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const push=createPush({stateRoot:root,eligible:()=>true});
  const register = (device,i) => push.subscribe({device,endpoint:'https://web.push.apple.com/q/'+i,keys:{auth:'a',p256dh:'p'}});
  assert.ok(isPushEndpoint('https://fcm.googleapis.com/fcm/send/1'));
  assert.equal(isPushEndpoint('https://mobile.example/notify'),false);
  for (let i=0;i<4;i++) register('phone',i);
  register('phone',0); assert.equal(push.count('phone'),4);
  assert.throws(()=>register('phone',4),{status:429});
  register('watch',4); assert.equal(push.count('watch'),1);
});

test('宿主服务回来后相同网关实例可再次建立会话',async () => {
  assert.deepEqual(inject,['webServer']);
  const services = new Map();
  const host = dshAdapter({get:key=>services.get(key)},'/tmp');
  await assert.rejects(host.create(),{status:503});
  services.set('connection',{browserPeer:'desktop'});
  services.set('typertGateway',{invoke:async request => ({sessionId:request.peer+'-session'})});
  assert.equal(await host.create(),'desktop-session');
  services.delete('typertGateway');
  await assert.rejects(host.create(),{status:503});
});
