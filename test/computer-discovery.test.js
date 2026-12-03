import test from 'node:test';
import { createServer } from 'node:http';
import { computerDiscovery, computerKeys } from '../lib/computer-discovery.js';
import { adminRegistryList, registryAction } from '../cloud/computer-registry.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import worker, { ComputerDirectory } from '../cloud/worker.js';
import {
  digestToken,
  encodeRecord,
  decodeRecord,
  directoryOrigin,
  directoryPath,
  invitation,
  parseInvitation,
  phoneEntry,
  readInvitation,
  shellOriginsPath,
} from '../public/computer-routes.js';
import { createGateway } from '../lib/gateway.js';
import { createPanel } from '../lib/panel.js';
import { createStore } from '../lib/store.js';
import { openTunnelOrigin } from '../lib/tunnel-origin.js';
import { MobileClient } from '../public/client.js';
import { cloudPackage } from '../lib/quick-tunnel.js';
import {
  protocol,
  publicText,
  newIdentity,
  fingerprint,
  associated,
  openBox,
  packBox,
  seal,
} from '../public/protocol.js';

const random = () => randomBytes(32).toString('base64url');
async function memoryDirectory(owner) {
  const map = new Map();
  const storage = { get: (k) => map.get(k), put: (k, v) => map.set(k, v), delete:k=>map.delete(k),
    list:({prefix,limit})=>new Map([...map].filter(([k])=>k.startsWith(prefix)).slice(0,limit)),
    transaction: (f) => f(storage) };
  return new ComputerDirectory({ storage }, { OWNER_SLOT: owner });
}
test('only enrolled computers publish encrypted routes and delegate enrollment', async () => {
  const writer = random(),
    child = random(),
    delegation = random(),
    stranger = random();
  const owner = await digestToken(writer),
    id = await digestToken(child),
    host = random(),
    reader = { id, key: random() };
  const directory = await memoryDirectory(owner);
  const fetch = (id, method, token, data, parent) =>
    directory.fetch(
      new Request(directoryOrigin + directoryPath + id, {
        method,
        headers: { Authorization: 'Bearer ' + token, ...(parent ? { 'X-Directory-Parent': parent } : {}) },
        body: data ? JSON.stringify(data) : undefined,
      })
    );
  const stamp = Date.now(),
    routes = [{ origin: 'https://new-machine.trycloudflare.com', name: '公网' }];
  const record = {
    ...(await encodeRecord(reader, host, routes, stamp)),
    delegateHash: await digestToken(delegation),
  };
  assert.equal((await fetch(id, 'PUT', child, record)).status, 403);
  assert.equal((await fetch(id + '/lan-dns', 'POST', child, {action:'addresses',addresses:[]})).status, 403);
  assert.equal((await fetch(owner, 'PUT', writer, record)).status, 200);
  assert.equal((await fetch(id + '/allow', 'POST', stranger, null, owner)).status, 403);
  assert.equal((await fetch(id + '/allow', 'POST', delegation, null, owner)).status, 200);
  assert.equal((await fetch(id + '/lan-dns', 'POST', stranger, {action:'addresses',addresses:[]})).status, 403);
  assert.equal((await fetch(owner + '/lan-dns', 'POST', child, {action:'addresses',addresses:[]})).status, 403);
  assert.equal((await fetch(id + '/lan-dns', 'POST', child, {action:'addresses',addresses:['8.8.8.8']})).status, 400);
  assert.equal((await fetch(id + '/lan-dns', 'POST', child, {action:'addresses',addresses:[]})).status, 503);
  assert.equal((await fetch(id, 'PUT', child, record)).status, 200);
  assert.equal((await fetch(id, 'PUT', child, record)).status, 409);
  const wire = await (await fetch(id, 'GET')).json();
  assert.ok(!JSON.stringify(wire).includes('trycloudflare'));
  assert.deepEqual(await decodeRecord(reader, host, wire), routes);
  await assert.rejects(decodeRecord(reader, random(), wire));
  assert.equal((await fetch(id, 'PUT', stranger, record)).status, 403);
});
test('pairing accepts pinned host plus a strictly bounded Cloudflare address, keeps legacy tickets', () => {
  const ticket = random() + '.' + random();
  assert.equal(parseInvitation(ticket).origin, '');
  const code = invitation(ticket, 'https://office-a.trycloudflare.com');
  assert.equal(
    parseInvitation(directoryOrigin + '/m/#pair=' + code).origin,
    'https://office-a.trycloudflare.com'
  );
  assert.throws(() => parseInvitation(ticket + '.https://evil.example'));
  assert.throws(() => parseInvitation('https://foreign.example/m/#pair=' + code));
  assert.match(cloudPackage('win32', 'x64')[0], /windows-amd64.exe$/);
});
test('each desktop advertises one shared phone entry and only its own configured LAN route', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-panel-routes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await createStore(root);
  const panelFor = address => createPanel({ root, store, network: { address: () => address, status: () => ({}) } });
  const office = panelFor('https://office-a.trycloudflare.com');
  assert.equal((await office.status()).phoneEntry, phoneEntry);
  assert.deepEqual((await office.status()).lan, []);
  const officeCode = await office.pair();
  assert.equal(officeCode.target, phoneEntry + '#pair=' + officeCode.code);
  assert.equal(parseInvitation(officeCode.target).origin, 'https://office-a.trycloudflare.com');
  const lan = 'https://192.168.7.42:3443';
  await writeFile(join(root, 'mobile-services.json'), JSON.stringify([
    { id: 'lan', name: '家里', kind: 'route', url: lan + '/m/' },
    { id: 'public', name: '公网', kind: 'route', url: directoryOrigin },
  ]));
  const home = panelFor(directoryOrigin);
  assert.deepEqual((await home.status()).lan, [lan + '/m/']);
  const homeCode = await home.pair();
  assert.equal(homeCode.target, phoneEntry + '#pair=' + homeCode.code);
  assert.equal(parseInvitation(homeCode.target).origin, '');
});
test('the deployment supplies exact legacy origins for its PWA, directory and old QR links', async t => {
  const lan = 'https://192.168.7.42:3443';
  const env = { LAN_SHELL_ORIGINS: [lan, lan, 'https://*.local', 'https://other.example', lan + '/m/'].join(' '),
    SHELL_VERSION: 'test', ASSETS: { fetch: () => new Response('shell') } };
  const load = (path, options) => worker.fetch(new Request(directoryOrigin + path, options), env);
  const response = await load(shellOriginsPath, { headers: { Origin: lan } });
  assert.deepEqual(await response.json(), { origins: [lan] });
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), lan);
  assert.equal((await load(directoryPath + random(), { method: 'OPTIONS', headers: { Origin: lan } })).status, 204);
  const other = 'https://192.168.7.42:4443';
  assert.equal((await load(shellOriginsPath, { headers: { Origin: other } })).status, 403);
  const csp = (await load('/m/')).headers.get('Content-Security-Policy');
  assert.ok(csp.includes(lan) && csp.includes(directoryOrigin) && !csp.includes('other.example') && !csp.includes(other));
  const ticket = random() + '.' + random(), requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    return load(shellOriginsPath);
  });
  assert.equal((await readInvitation(phoneEntry + '#pair=' + ticket)).origin, '');
  assert.deepEqual(requests, []);
  assert.deepEqual(await readInvitation(lan + '/m/#pair=' + ticket), parseInvitation(ticket));
  await assert.rejects(readInvitation(other + '/m/#pair=' + ticket));
  assert.deepEqual(requests, [directoryOrigin + shellOriginsPath]);
});
test('a rotated preferred route still verifies the original host key before reconnecting', async (t) => {
  const pub = await publicText((await newIdentity()).publicKey),
    host = await fingerprint(pub);
  const reader = { id: random(), key: random() },
    client = new MobileClient(directoryOrigin);
  const old = 'https://old-name.trycloudflare.com',
    fresh = 'https://new-name.trycloudflare.com';
  client.loadRoutes(host);
  client.device = { host, discovery: reader };
  client.entries = [{ name: '公网', origin: old }];
  client.preferred = old;
  const record = await encodeRecord(reader, host, [{ name: '公网', origin: fresh }], Date.now());
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    seen.push(url.href);
    if (url.pathname.startsWith(directoryPath)) return Response.json(record);
    if (url.origin === fresh)
      return Response.json({ protocol, publicKey: pub, epoch: 'new', serverTime: Date.now() });
    return new Response('', { status: 503 });
  });
  await client.resume(client.device);
  assert.equal(client.activeOrigin, fresh);
  assert.equal(client.preferred, fresh);
  assert.ok(!client.entries.some((e) => e.origin === old));
  assert.ok(seen.some((x) => x.startsWith(old)));
});
test('mobile-only tunnel carries separate authenticated event frames over WebSocket', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ws-'));
  const store = await createStore(root);
  const session = 'session-' + crypto.randomUUID();
  const host = {
    async *events() {
      yield { type: 'snapshot', text: '一' };
      yield { type: 'delta', text: '二' };
    },
  };
  const gw = createGateway(store, host),
    edge = await openTunnelOrigin(gw.handle);
  t.after(async () => {
    edge.close();
    gw.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + edge.port,
    client = new MobileClient(base);
  const legacy = 'https://192.168.7.42:3443';
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => url === directoryOrigin + shellOriginsPath
    ? Promise.resolve(Response.json({origins: [legacy]})) : nativeFetch(url, options));
  assert.equal((await fetch(base + '/m/panel/pair', { method: 'POST' })).status, 404);
  const allowed = await fetch(base + '/api/m/v1/info', { headers: { Origin: directoryOrigin } });
  assert.equal(allowed.headers.get('Access-Control-Allow-Origin'), directoryOrigin);
  const oldIcon = await fetch(base + '/api/m/v1/info', { method: 'OPTIONS', headers: { Origin: legacy } });
  assert.equal(oldIcon.status, 204);
  assert.equal(oldIcon.headers.get('Access-Control-Allow-Origin'), legacy);
  assert.equal((await fetch(base + '/api/m/v1/info', { headers: {Origin: 'https://192.168.7.43:3443'} })).status, 403);
  assert.equal(
    (await fetch(base + '/api/m/v1/info', { headers: { Origin: 'https://foreign.invalid' } })).status,
    403
  );
  const device = await client.pair(store.invite());
  const id = crypto.randomUUID(),
    epoch = client.info.epoch,
    action = 'events/stream';
  const aad = (n) => associated(epoch, 'GET', action, id, n);
  const signed = await seal(device.keys.up, aad('request'), { session, time: Date.now() });
  const query = new URLSearchParams({ id, device: device.id, epoch, box: packBox(signed) });
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/m/v1/' + action + '?' + query, {
    origin: legacy,
  });
  const frames = await new Promise((resolve, reject) => {
    let buffer = '';
    const packets = [];
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('stream timeout'));
    }, 5000);
    ws.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    ws.on('message', (chunk) => {
      buffer += chunk.toString();
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line.startsWith('data: ')) packets.push(JSON.parse(line.slice(6)));
      }
      if (packets.length === 2) {
        clearTimeout(timer);
        resolve(packets);
      }
    });
  });
  const done = once(ws, 'close');
  ws.close();
  await done;
  assert.deepEqual(
    await Promise.all(frames.map((box, i) => openBox(device.keys.down, aad(i), box))).then((rows) =>
      rows.map((r) => r.text)
    ),
    ['一', '二']
  );
});

test('an enrolled Harness registers only its companion and both services appear on the same computer',async t=>{
  const root=await mkdtemp(join(tmpdir(),'paired-services-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const parent=join(root,'dsh'), child=join(root,'codex');
  const owner=await digestToken(computerKeys(parent).writer);
  const directory=await memoryDirectory(owner);
  const server=createServer(async(req,res)=>{
    const chunks=[]; for await(const c of req) chunks.push(c);
    const response=await directory.fetch(new Request(directoryOrigin+req.url,{
      method:req.method,headers:req.headers, ...(chunks.length ? {body:Buffer.concat(chunks)} : {})}));
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const publishTo='http://127.0.0.1:'+server.address().port;
  const services=[];
  try {
    for (const [state,engine,version] of [[parent,'dsh','0.24.12'],[child,'codex','0.4.4']]) {
      const store=await createStore(state);
      services.push(await computerDiscovery({root:state,state,engine,version,store,publishTo}));
    }
    const [dsh,codex]=services, slot=codex.descriptor('full').discovery.id;
    await codex.publish(); assert.equal(codex.status().enrolled,false);
    assert.equal(await dsh.admitCompanion(slot),false);
    await dsh.publish(); assert.equal(await dsh.admitCompanion(slot),true); await codex.publish();
    assert.equal(codex.status().enrolled,true);
    const list=await adminRegistryList(directory.storage,owner);
    assert.equal(list.length,2);assert.deepEqual(list.map(r=>r.engine),['dsh','codex']);
    assert.ok(list.every(r=>r.registration==='approved' && r.published && r.name===list[0].name));
    assert.notEqual(list[0].fingerprint,list[1].fingerprint);
    assert.equal(await registryAction(directory.storage,owner,slot,'disable'),200);
    assert.equal(await dsh.admitCompanion(slot),false);
  } finally {
    await Promise.all(services.map(s=>s.close()));await new Promise(resolve=>server.close(resolve));
  }
});
