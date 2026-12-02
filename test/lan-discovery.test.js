import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {macLanAddresses} from '../lib/lan-listener.js';
import {bonjourTLS} from '../lib/bonjour-tls.js';
import {hasStandaloneLan,liveLan,routeList,routeOrigins} from '../lib/routes.js';
import {createStore} from '../lib/store.js';
import {directoryOrigin, directoryPath, encodeRecord, tokenPattern} from '../public/computer-routes.js';
import {MobileClient} from '../public/client.js';

const origin='https://fixture-mac.local:3443';
const previous='https://192.168.1.10:3443';
const route={origin,name:'家中 Wi-Fi'};
function temp(t) {
  const root=mkdtempSync(join(tmpdir(),'dsh-roaming-'));
  t.after(()=>rmSync(root,{force:true,recursive:true})); return root;
}
test('an embedded DeepSeek listener and an existing Mac icon keep independent leases', t=>{
  const root=temp(t), now=Date.now();
  const managed='https://h-'+'a'.repeat(32)+'.lan.sunsetfield.xyz:3445';
  const lease=(file,origin,time)=>writeFileSync(join(root,file),JSON.stringify({origin,addresses:['192.168.1.10'],updatedAt:time}));
  assert.equal(hasStandaloneLan(root),false);
  lease('lan-listener.json',origin,now);lease('desktop-lan-listener.json',managed,now);
  assert.equal(liveLan(root).origin,managed);
  lease('desktop-lan-listener.json',managed,now-100000);
  assert.equal(liveLan(root).origin,origin);
  writeFileSync(join(root,'mobile-services.json'),JSON.stringify([{id:'home',kind:'route',name:'家中 Wi-Fi',url:origin,autoLan:true}]));
  assert.equal(hasStandaloneLan(root),true);
});

test('Bonjour follows private Wi-Fi and Ethernet addresses; retired IPs remain only trusted page origins', t=>{
  const ip=address=>({family:'IPv4',internal:false,address});
  assert.deepEqual(macLanAddresses({en0:[ip('192.168.1.55')],en1:[ip('10.0.0.3'),ip('8.8.8.8')],utun0:[ip('10.0.1.1')],lo0:[ip('127.0.0.1')]}), ['10.0.0.3','192.168.1.55']);
  const root=temp(t);
  writeFileSync(join(root,'mobile-services.json'),JSON.stringify([{id:'home',kind:'route',name:route.name,url:origin,autoLan:true,legacyOrigins:[previous,'https://other.example']} ]));
  function state(time,addresses) {writeFileSync(join(root,'lan-listener.json'),JSON.stringify({origin,addresses,updatedAt:time}));}
  state(Date.now(),['192.168.1.55']); assert.deepEqual(routeList(root),[route]);
  state(Date.now()-100000,['192.168.1.55']); assert.deepEqual(routeList(root),[]);
  assert.deepEqual(routeOrigins(root),[origin,previous]);
  state(Date.now(),[]); assert.deepEqual(routeList(root),[]);
});
test('Bonjour leaf is issued for the local hostname and renewed under the same private CA',t=>{
  const root=temp(t), folder=join(root,'tls','bonjour');
  const first=bonjourTLS(root,'fixture-mac.local');
  const der=readFileSync(first.certificate);
  const second=bonjourTLS(root,'fixture-mac.local',Date.now()+353*86400000);
  assert.deepEqual(readFileSync(second.certificate),der); assert.notEqual(first.options.cert,second.options.cert);
  assert.equal(statSync(join(folder,'ca.key')).mode & 0o777,0o600);
  assert.throws(()=>bonjourTLS(root,'other.example'));
});
test('a pinned old LAN IP migrates through its authenticated directory and still verifies the same computer',async t=>{
  const root=temp(t), store=await createStore(root);
  const random=()=>Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const discovery={id:random(),key:random()};assert.ok(tokenPattern.test(discovery.id));
  const record=await encodeRecord(discovery,store.hostId,[route],Date.now());
  const phone=new MobileClient(directoryOrigin); phone.device={host:store.hostId,discovery}; phone.loadRoutes(store.hostId);
  phone.entries=[{name:route.name,origin:previous}];phone.preferred=previous;
  let correct=false;
  t.mock.method(globalThis,'fetch',async url=>{
    if(url===directoryOrigin+directoryPath+discovery.id)return Response.json(record);
    if(url===origin+'/api/m/v1/info')return Response.json({protocol:'dsh-replica/2',publicKey:correct?store.publicKey:'invalid'});
    throw new Error('旧地址已离线');
  });
  await assert.rejects(phone.connect(store.hostId)); assert.equal(phone.preferred,previous);
  correct=true; await phone.connect(store.hostId);assert.equal(phone.preferred,origin);assert.equal(phone.activeOrigin,origin);
  assert.deepEqual(phone.entries,[route]);
});

test('automatic routes allow slow verified Bonjour to win and return to Wi-Fi after cellular',async t=>{
  const root=temp(t), store=await createStore(root), other=await createStore(join(root,'second'));
  const phone=new MobileClient(directoryOrigin);
  phone.device={host:store.hostId,id:'paired'};phone.loadRoutes(store.hostId);
  phone.entries=[route,{name:'公网',origin:directoryOrigin}];
  let local='slow';
  t.mock.method(globalThis,'fetch',async url=>{
    if (url.startsWith(origin) && local==='offline') throw new Error('LAN unreachable');
    if (url.startsWith(origin) && local==='slow') await new Promise(resolve=>setTimeout(resolve,550));
    return Response.json({protocol:'dsh-replica/2',publicKey:url.startsWith(origin) && local==='other'?other.publicKey:store.publicKey});
  });
  await phone.connect(store.hostId);assert.equal(phone.activeOrigin,origin);
  local='offline'; await phone.connect(store.hostId);assert.equal(phone.activeOrigin,directoryOrigin);
  local='other';assert.equal(await phone.preferLan(),false);assert.equal(phone.activeOrigin,directoryOrigin);
  local='up';assert.equal(await phone.preferLan(),true);assert.equal(phone.activeOrigin,origin);
  await phone.selectRoute(directoryOrigin);assert.equal(await phone.preferLan(),false);
  assert.equal(phone.activeOrigin,directoryOrigin);assert.equal(phone.preferred,directoryOrigin);
  await phone.selectRoute('');assert.equal(phone.activeOrigin,origin);
});
