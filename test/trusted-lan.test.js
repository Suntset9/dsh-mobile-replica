import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import forge from 'node-forge';
import { reconcileLanDns } from '../cloud/lan-dns.js';
import { trustedLan } from '../lib/trusted-lan.js';
import { startWindowsLan } from '../lib/windows-lan.js';
import { startBonjourLan } from '../lib/bonjour-gateway.js';
import { createStore } from '../lib/store.js';
import { directoryLanName, directoryOrigin, directoryPath, encodeRecord, isLanOrigin, publicLanRoute } from '../public/computer-routes.js';
import { MobileClient } from '../public/client.js';

const random = () => randomBytes(32).toString('base64url');
const day = 86400000;
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(),'dsh-trusted-lan-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('directory DNS updates only a slot’s private A records and its current DNS-01 proof',async()=>{
  const id = random(), host = directoryLanName(id), records = new Map();
  const env = {LAN_DNS_TOKEN:'fixture',LAN_DNS_ZONE_ID:'a'.repeat(32)};
  let mutations = 0;
  async function provider(url,options) {
    const path = new URL(url);
    assert.equal(path.origin,'https://api.cloudflare.com');
    assert.equal(options.headers.Authorization,'Bearer fixture');
    assert.equal(options.redirect,'manual');
    if (!options.method) return Response.json({success:true,result:[...records.values()].filter(r=>r.name===path.searchParams.get('name'))});
    assert.equal(path.pathname,'/client/v4/zones/'+env.LAN_DNS_ZONE_ID+'/dns_records/batch');
    const batch = JSON.parse(options.body);
    mutations++;
    for (const row of batch.deletes) records.delete(row.id);
    for (const row of batch.posts) {
      assert.ok([host,'_acme-challenge.'+host].includes(row.name));
      assert.equal(row.proxied,false);
      const id = random(); records.set(id,{...row,id,content:row.type==='TXT' ? '"'+row.content+'"' : row.content});
    }
    return Response.json({success:true,result:{}});
  }
  const dns = data => reconcileLanDns(env,id,data,provider);
  for(const ip of ['127.0.0.1','169.254.1.1','192.168.1.999','192.168.1.01','0.0.0.0','8.8.8.8','fe80::1'])
    assert.equal(await dns({action:'addresses',addresses:[ip]}),400);
  assert.equal(await dns({action:'present',proof:'arbitrary TXT'}),400);
  assert.equal(await dns({action:'delete'}),400);
  assert.equal(await dns({action:'addresses',addresses:['192.168.1.8','10.0.0.9'],name:'elsewhere.example'}),200);
  assert.equal(await dns({action:'addresses',addresses:['10.0.0.9','192.168.1.8']}),200);
  assert.equal(mutations,1);
  await dns({action:'addresses',addresses:['192.168.50.8']});
  const first=random(), second=random();
  await dns({action:'present',proof:first}); await dns({action:'present',proof:second});
  await dns({action:'clear',proof:first});
  assert.deepEqual([...records.values()].map(r=>r.content),['192.168.50.8','"'+second+'"']);
  await dns({action:'clear',proof:second}); await dns({action:'addresses',addresses:[]});
  assert.equal(records.size,0);
  records.set('manual',{id:'manual',name:host,type:'A',content:'192.168.1.9'});
  assert.equal(await dns({action:'addresses',addresses:[]}),409);
  assert.ok(records.has('manual'));
  const redirected = async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return Response.redirect('https://elsewhere.invalid/', 302);
  };
  await assert.rejects(reconcileLanDns(env, id, {action:'addresses',addresses:[]}, redirected),
    {dnsFailure:{step:'list',status:302}});
});

function certificate(name, time) {
  const pki = forge.pki, keys = pki.rsa.generateKeyPair(2048), cert = pki.createCertificate();
  cert.publicKey=keys.publicKey;cert.serialNumber='01'+randomBytes(8).toString('hex');
  cert.validity.notBefore=new Date(time-day);cert.validity.notAfter=new Date(time+29*day);
  cert.setSubject([{name:'commonName',value:name}]);cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{name:'subjectAltName',altNames:[{type:2,value:name}]}]);
  cert.sign(keys.privateKey,forge.md.sha256.create());
  return {key:pki.privateKeyToPem(keys.privateKey),cert:pki.certificateToPem(cert)};
}

test('roaming and restarting reuse the local TLS keypair; renewal failure serves the valid chain only until expiry',async t=>{
  const root=temporary(t), name=directoryLanName(random()), updates=[];
  let time=Date.now(), issues=0, online=true, authorized=false;
  const options={root,name,now:()=>time,available:()=>authorized,changed:()=>{},
    update:async data=>{if(!online)throw Error('offline');updates.push(data);},
    issue:async ()=>{issues++;if(!online)throw Error('offline');return certificate(name,time);}};
  let lan=trustedLan(options);
  const old=['192.168.1.7'], next=['10.0.0.20'];
  await lan.refresh(old);assert.equal(issues,0);assert.equal(lan.ready(old),false);
  authorized=true;await lan.refresh(old);assert.equal(issues,1);assert.ok(lan.context());assert.ok(lan.ready(old));
  if (process.platform !== 'win32') assert.equal(statSync(join(root,'tls',name,'server.json')).mode & 0o077,0);
  lan.close();lan=trustedLan(options);
  assert.ok(lan.ready(old));await lan.refresh(old);assert.equal(issues,1);
  assert.equal(lan.ready(next),false);await lan.refresh(next);assert.ok(lan.ready(next));assert.equal(issues,1);
  assert.deepEqual(updates.map(u=>u.addresses),[old,next]);
  time+=21*day;online=false;await lan.refresh(next);assert.ok(lan.ready(next));
  time+=9*day;assert.equal(lan.context(),undefined);
  online=true;await lan.refresh(next);assert.ok(lan.ready(next));assert.equal(issues,2);
  await lan.refresh([]);assert.equal(lan.ready([]),false);assert.deepEqual(updates.at(-1).addresses,[]);
  lan.close();
});

test('a paired PWA discovers its own certified LAN, falls back to public and returns on Wi-Fi',async t=>{
  const root=temporary(t), store=await createStore(root), other=await createStore(join(root,'other'));
  const reader={id:random(),key:random()}, stranger=directoryLanName(random());
  const lan='https://'+directoryLanName(reader.id)+':3444',foreign='https://'+stranger+':3444';
  assert.ok(isLanOrigin(lan));assert.ok(publicLanRoute(lan,reader.id));
  for(const bad of [foreign,lan+'/m/',lan.replace(':3444',':443'),lan.replace('.lan.','.other.lan.')]) assert.equal(publicLanRoute(bad,reader.id),false);
  const catalog=await encodeRecord(reader,store.hostId,[{name:'局域网',origin:lan},{name:'其他',origin:foreign}],Date.now());
  const phone=new MobileClient(directoryOrigin);phone.device={host:store.hostId,id:'paired',discovery:reader};
  phone.loadRoutes(store.hostId);let state='wifi',unrelatedCalls=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if(url===directoryOrigin+directoryPath+reader.id)return Response.json(catalog);
    if(url.startsWith(foreign))unrelatedCalls++;
    if(url.startsWith(lan) && state==='cellular')throw Error('unreachable');
    return Response.json({protocol:'dsh-replica/2',publicKey:state==='wrong' && url.startsWith(lan) ? other.publicKey : store.publicKey});
  });
  await phone.connect(store.hostId);assert.equal(phone.activeOrigin,lan);
  state='cellular';await phone.connect(store.hostId);assert.equal(phone.activeOrigin,directoryOrigin);
  state='wrong';assert.equal(await phone.preferLan(),false);
  state='wifi';assert.ok(await phone.preferLan());assert.equal(phone.activeOrigin,lan);
  assert.equal(unrelatedCalls,0);
});

test('a background reconnect waits for a manual LAN switch and can recover when LAN is offline', async () => {
  const host = random(), lan = 'https://' + directoryLanName(random()) + ':3444';
  for (const online of [true, false]) {
    const client = new MobileClient(directoryOrigin);
    client.device = {id:'paired', host};
    client.loadRoutes(host);
    client.entries = [{name:'局域网',origin:lan}];
    client.preferred = directoryOrigin;
    client.useRoute({origin:directoryOrigin,info:{}});
    const handshake = Promise.withResolvers(), attempts = [];
    client.verifyRoute = async origin => {
      attempts.push(origin);
      if (origin === lan) {
        await handshake.promise;
        if (!online) throw new TypeError('LAN unreachable');
      }
      return {origin,info:{}};
    };
    const picked = client.selectRoute(lan);
    const resumed = client.connect(host);
    assert.deepEqual(attempts,[lan]);
    handshake.resolve();
    if (online) await picked;
    else await assert.rejects(picked,/LAN unreachable/);
    await resumed;
    assert.deepEqual(attempts,online ? [lan] : [lan,directoryOrigin]);
    assert.equal(client.preferred,online ? lan : directoryOrigin);
    assert.equal(client.activeOrigin,client.preferred);
  }
});

test('one LAN listener serves the managed chain by SNI and still serves existing Bonjour clients',async t=>{
  const root=temporary(t), hostId=random(), name=directoryLanName(random());
  const legacy='dsh-'+Buffer.from(hostId,'base64url').toString('hex').slice(0,16)+'.local';
  const leaf=certificate(name,Date.now()), ip='127.0.0.1';
  const probe=createServer();probe.listen(0,ip);await once(probe,'listening');
  const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
  const lan=startWindowsLan({root,hostId,ports:[port],addresses:()=>[ip],advertise:()=>{},
    lanDns:{name,available:()=>true,update:async()=>{},issue:async()=>leaf},
    handle:(_req,res)=>res.end('mobile')});
  t.after(()=>lan.close());
  await lan.refresh();
  function get(sni,ca,path='/api/m/v1/health',host=sni) {
    return new Promise((resolve,reject)=>{
      const req=request({hostname:ip,port,path,servername:sni,ca,agent:false,headers:{Host:host+':'+port}},res=>{
        assert.ok(res.socket.authorized);res.resume();res.on('end',()=>resolve(res.statusCode));
      });
      req.on('error',reject);req.end();
    });
  }
  for(let i=0;i<40 && JSON.parse(readFileSync(join(root,'lan-listener.json'))).origin!=='https://'+name+':'+port;i++) await delay(10);
  assert.equal(await get(name,leaf.cert),200);
  assert.equal(await get(name,leaf.cert,'/m/panel/status'),404);
  assert.equal(await get(name,leaf.cert,'/api/m/v1/health','another.example'),403);
  const oldCa=new X509Certificate(readFileSync(join(root,'tls',legacy,'DSH-Mobile-LAN.cer'))).toString();
  assert.equal(await get(legacy,oldCa),200);
  await assert.rejects(get(name,oldCa));
});

test('the standalone DeepSeek Mac gateway serves its certified hostname and the old icon on the same port',async t=>{
  const root=temporary(t), name='fixture-dsh.local', managed=directoryLanName(random()), ip='127.0.0.1';
  const leaf=certificate(managed,Date.now()), issuing=Promise.withResolvers();
  const reserve=createServer(); reserve.listen(0,ip); await once(reserve,'listening');
  const port=reserve.address().port; await new Promise(resolve=>reserve.close(resolve));
  const options={root,name,port,addresses:()=>['192.168.1.8'],log(){},
    async bind(server) {server.listen(port,ip);await once(server,'listening');return server;},
    handler:origin=>(_req,res)=>res.end(origin),
    lanDns:{name:managed,available:()=>true,update:async()=>{},issue:()=>issuing.promise}};
  const lan=startBonjourLan(options); t.after(()=>lan.close()); await lan.refresh();
  const state=()=>JSON.parse(readFileSync(join(root,'lan-listener.json')));
  const old='https://'+name+':'+port, target='https://'+managed+':'+port;
  assert.equal(state().origin,old);
  const legacyCa=readFileSync(join(root,'tls','bonjour','ca.pem'));
  function get(sni, ca, host=sni) {
    return new Promise((resolve,reject)=>{
      const req=request({hostname:ip,port,servername:sni,ca,agent:false,headers:{Host:host+':'+port}},res=>{
        assert.ok(res.socket.authorized);let body='';res.on('data',part=>{body+=part;});
        res.on('end',()=>resolve([res.statusCode,body]));
      });req.on('error',reject);req.end();
    });
  }
  assert.deepEqual(await get(name,legacyCa),[200,old]);
  issuing.resolve(leaf);
  for(let i=0;i<100 && state().origin!==target;i++) await delay(10);
  assert.equal(state().origin,target);
  const other=startBonjourLan(options);
  try { await other.refresh(); } finally { await other.close(); }
  assert.equal(state().origin,target);
  assert.deepEqual(await get(managed,leaf.cert),[200,target]);
  assert.deepEqual(await get(name,legacyCa),[200,old]);
  assert.equal((await get(name,legacyCa,managed))[0],403);
});
