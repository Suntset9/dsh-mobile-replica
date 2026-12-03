import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/store.js';
import { createGateway } from '../lib/gateway.js';
import { localAdminChat } from '../lib/admin-chat.js';
import { adminChatDevice, chatOwner } from '../public/admin-chat-policy.js';
import { directoryOrigin } from '../public/computer-routes.js';
import { associated, newIdentity, openBox, publicText, seal, trafficKeys } from '../public/protocol.js';

test('personal defaults migrate legacy chat once and keep local restrictions across restarts', async t => {
  const root=await mkdtemp(join(tmpdir(),'workspace-preference-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=await createStore(root);
  const start=()=>localAdminChat({store,changed:()=>{}});
  let chat=start();
  chat.applyDirectoryDefault(true);
  const first=chat.publication(directoryOrigin);
  assert.equal(first.scope,'workspace');
  assert.equal(first.automatic,true);
  chat=start();
  assert.equal(chat.status().scope,'workspace');
  assert.equal(chat.publication(directoryOrigin),undefined);
  chat.applyDirectoryDefault(true);
  assert.equal(chat.publication(directoryOrigin).generation,first.generation);
  chat.applyDirectoryDefault(false);
  assert.equal(chat.status().enabled,false);
  chat.applyDirectoryDefault(true);
  assert.notEqual(chat.publication(directoryOrigin).generation,first.generation);
  for (const legacy of [{}, {scope:'chat'}]) {
    store.setting('githubAdminChat',{owner:chatOwner.id,generation:first.generation,...legacy});
    chat=start(); chat.applyDirectoryDefault(false);
    assert.equal(chat.status().scope,'chat');
    chat.applyDirectoryDefault(true);
    assert.equal(chat.status().scope,'workspace');
    assert.notEqual(chat.publication(directoryOrigin).generation,first.generation);
  }
  chat.set(true,'chat');
  chat=start(); chat.applyDirectoryDefault(true);
  assert.equal(chat.status().scope,'chat');
  chat.set(false);
  chat=start(); chat.applyDirectoryDefault(true);
  assert.equal(chat.status().enabled,false);
});

test('temporary browser chats without device enrollment and cannot change gateway permissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'owner-chat-gateway-'));
  const store = await createStore(root), identity = await newIdentity();
  const publicKey = await publicText(identity.publicKey);
  const slot = 's'.repeat(43), writer = 'w'.repeat(43), grant = 'a'.repeat(43) + '.' + 'b'.repeat(43);
  let verifiedScope;
  async function listen(server) {
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
    return 'http://127.0.0.1:' + server.address().port;
  }
  t.after(() => rm(root,{recursive:true,force:true}));
  const directory = await listen(createServer(async (req,res) => {
    const chunks=[]; for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks));
    const valid = req.url === '/directory/v1/' + slot + '/verify-chat' &&
      req.headers.authorization === 'Bearer ' + writer && data.grant === grant && data.publicKey === publicKey &&
      data.generation === store.setting('githubAdminChat').generation && data.host === store.hostId;
    res.writeHead(valid ? 200 : 401,{'Content-Type':'application/json'}).end(JSON.stringify({validForMs:30000, scope:verifiedScope}));
  }));
  const chat = localAdminChat({store,slot,writer,directory,changed:()=>{},signal:new AbortController().signal});
  const sent = [];
  const network = {adminChat:chat,descriptor:()=>({items:[],label:'Mac',discovery:{},admission:{}})};
  const gateway = createGateway(store,{send:async (id,text) => sent.push(text)},null,null,undefined,null,null,null,null,null,network);
  t.after(() => gateway.close());
  const origin = await listen(createServer(gateway.handle));
  const info = await (await fetch(origin+'/api/m/v1/info')).json();
  const keys = await trafficKeys(identity.privateKey, info.publicKey, info.publicKey, publicKey);
  async function request(action, payload = {}) {
    const id=crypto.randomUUID(), aad=associated(info.epoch,'POST',action,id,'request');
    const box=await seal(keys.up,aad,{adminGrant:grant,time:Date.now(),...payload});
    const response=await fetch(origin+'/api/m/v1/'+action,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id,epoch:info.epoch,device:adminChatDevice,publicKey,box})});
    return {response,read:async()=>openBox(keys.down,associated(info.epoch,'POST',action,id,0),await response.json())};
  }
  assert.equal((await request('sessions')).response.status,403);
  chat.set(true);
  assert.deepEqual(await (await request('sessions')).read(),{chats:[]});
  assert.equal((await request('session/send',{session:'session-owner',text:'hello',messageId:crypto.randomUUID()})).response.status,200);
  assert.deepEqual(sent,['hello']);
  for (const action of ['device/access','permission/select','ext/invoke','file/read','pair']) {
    assert.equal((await request(action)).response.status,403,action);
  }
  assert.equal((await request('session/send',{session:'session-owner',text:'/permission full',messageId:crypto.randomUUID()})).response.status,403);
  const old = store.setting('githubAdminChat');
  store.setting('githubAdminChat',{owner:old.owner,generation:old.generation});
  assert.equal(chat.status().scope,'chat');
  assert.equal((await request('device/access',{scope:'workspace'})).response.status,403);
  chat.set(true,'workspace');
  assert.notEqual(store.setting('githubAdminChat').generation,old.generation);
  assert.equal((await request('device/access')).response.status,403);
  verifiedScope = 'workspace';
  assert.equal((await (await request('device/access')).read()).tier,'full');
  assert.deepEqual(await (await request('routes/list')).read(),{items:[],label:'Mac',tier:'full'});
  for (const action of ['pair','device/restrict','push/subscribe']) assert.equal((await request(action)).response.status,403,action);
  chat.set(true,'chat');
  assert.equal((await request('device/access')).response.status,403);
  assert.equal((await request('sessions')).response.status,200);
  chat.set(false);
  assert.equal((await request('sessions')).response.status,403);
  assert.equal(store.devices().length,0);
});
