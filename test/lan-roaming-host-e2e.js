// Two loopback interfaces stand in for DHCP addresses; real TLS, Harness and mobile protocol throughout.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { startBonjourLan } from '../lib/bonjour-gateway.js';
import { createLanHandler } from '../lib/lan-proxy.js';
import { liveLan, routeList } from '../lib/routes.js';
import { MobileClient } from '../public/client.js';
import { until, withPhoneHost } from './phone-host-fixture.js';

await withPhoneHost(async ({base, store, root, a}) => {
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe,'listening');
  const port=probe.address().port; await new Promise(resolve => probe.close(resolve));
  const name='fixture-mac.local', origin='https://'+name+':'+port;
  const map = new Map([['192.168.1.10','127.0.0.1'], ['192.168.1.55','::1']]);
  let interfaces = ['192.168.1.10'];
  const announcements = [];
  const options = {root, name, port, addresses:()=>interfaces, log() {},
    handler:address=>createLanHandler({origin:address,fixed:base,candidates:()=>[],expectedKey:()=>store.publicKey,log() {}}),
    async bind(server, ip) { server.listen(port,map.get(ip)); await once(server,'listening'); return server; },
  };
  const watcher = startBonjourLan({...options, advertise:online=>announcements.push(online)});
  await watcher.refresh();
  const ca=readFileSync(join(root,'tls','bonjour','ca.pem'));
  const originalFetch=globalThis.fetch;
  function secureFetch(input, options={}) {
    const url=new URL(input);
    if(url.origin!==origin) return originalFetch(input, options);
    return new Promise((resolve,reject)=>{
      const address=map.get(interfaces[0]);
      if(!address) { reject(new Error('fixture is offline')); return; }
      const req=https.request(url,{ca,agent:false,autoSelectFamily:false,lookup(_host,opts,cb) {
        const family=address==='::1'?6:4;
        if(opts.all) cb(null,[{address,family}]); else cb(null,address,family);
      },method:options.method || 'GET',headers:options.headers,signal:options.signal},res=>{
        assert.ok(res.socket.authorized);
        resolve(new Response(Readable.toWeb(res),{status:res.statusCode,headers:res.headers}));
      });
      req.once('error',reject); req.end(options.body);
    });
  }
  globalThis.fetch=secureFetch;
  try {
    assert.deepEqual(liveLan(root).addresses,['192.168.1.10']);
    const duplicate = startBonjourLan(options);
    try { await duplicate.refresh(); } finally { await duplicate.close(); }
    assert.deepEqual(liveLan(root).addresses,['192.168.1.10']);
    const phone=new MobileClient(origin); await phone.pair(store.invite());
    const device=phone.device, chat=await phone.newSession(a);
    await phone.send(chat.id,'换址前的消息',crypto.randomUUID());
    await until(async ()=>(await phone.messages(chat.id)).messages.some(m=>m.role==='assistant'), '换址前的回复');
    interfaces=[]; await watcher.refresh(); assert.equal(liveLan(root),null);
    interfaces=['192.168.1.55']; await watcher.refresh();
    assert.deepEqual(announcements.filter((value,i)=>i===0 || value!==announcements[i-1]),[true,false,true]);
    assert.deepEqual(liveLan(root).addresses,interfaces); assert.equal(routeList(root)[0].origin,origin);
    assert.deepEqual(readFileSync(join(root,'tls','bonjour','ca.pem')),ca);
    await phone.connect(store.hostId); assert.equal(phone.device,device);
    await phone.send(chat.id,'换址后的消息',crypto.randomUUID());
    await until(async ()=>(await phone.messages(chat.id)).messages.filter(m=>m.role==='assistant').length===2, '换址后的回复');
    const messages=(await phone.messages(chat.id)).messages;
    assert.deepEqual(messages.filter(m=>m.role==='user').map(m=>m.text), ['换址前的消息','换址后的消息']);
    const denied=await fetch(origin+'/m/panel/status'); assert.equal(denied.status,403); await denied.body.cancel();
    console.log('PASS real TLS and isolated Harness: two binds, Wi-Fi loss, same trusted name, pairing and chat before and after DHCP');
  } finally { globalThis.fetch=originalFetch; await watcher.close(); }
});
