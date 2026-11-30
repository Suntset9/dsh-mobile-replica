import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { createLanHandler } from '../lib/lan-proxy.js';

function loadWorker(globals) {
  const context = createContext(globals);
  const run = file => runInContext(readFileSync(new URL('../public/'+file,import.meta.url),'utf8'),context);
  globals.importScripts = url => run(new URL(url,'https://worker.test').pathname.split('/').at(-1));
  run('sw.js');
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
async function close(server) {
  if (!server.listening) return;
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

test('LAN serves the home screen without DSH and the first request follows a changed port', async t => {
  const candidates = [];
  const forwarded = [];
  async function startHost(name, publicKey = 'paired-host') {
    const host = http.createServer(async (req, res) => {
      if (req.url === '/api/m/v1/info') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ protocol: 'dsh-replica/2', publicKey }));
        return;
      }
      const body = [];
      for await (const chunk of req) body.push(chunk);
      forwarded.push([name, req.method, req.url, Buffer.concat(body).toString()]);
      if (req.url.endsWith('/session/send')) { res.destroy(); return; }
      res.end(name);
    });
    candidates.push(await listen(host));
    t.after(() => close(host));
    return host;
  }
  const proxy = http.createServer();
  const base = await listen(proxy);
  t.after(() => close(proxy));
  const logs = [];
  proxy.on('request', createLanHandler({ origin: base, fixed: null, candidates: () => candidates,
    expectedKey: () => 'paired-host', log: line => logs.push(line) }));
  for (const path of ['/m', '/m/', '/m/sw.js', '/m/app.js?v=old', '/m/open/session-from-lockscreen']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-security-policy'));
    assert.ok((await res.text()).length > 100);
  }
  assert.equal((await fetch(base + '/m/panel/status')).status, 403);
  assert.equal((await fetch(base + '/api/m/v1/info')).status, 503);

  await startHost('test-instance', 'other-key');
  const old = await startHost('old');
  assert.equal(await (await fetch(base + '/api/m/v1/health')).text(), 'old');
  await close(old);
  await startHost('new');
  const pair = await fetch(base + '/api/m/v1/pair', { method: 'POST', body: 'one-time-ticket' });
  assert.equal(await pair.text(), 'new');
  const send = await fetch(base + '/api/m/v1/session/send', { method: 'POST', body: 'one-message' });
  assert.equal(send.status, 503);
  assert.deepEqual(forwarded, [
    ['old', 'GET', '/api/m/v1/health', ''], ['new', 'POST', '/api/m/v1/pair', 'one-time-ticket'],
    ['new', 'POST', '/api/m/v1/session/send', 'one-message'],
  ]);
  await fetch(base + '/api/m/v1/question/list');
  await fetch(base + '/api/m/v1/approval/list');
  assert.ok(!logs.some(line => line.includes('/list → 200')));
  assert.ok(logs.some(line => line.includes('/session/send → 503')));
});

test('installed PWA keeps its cached homepage on 503 and leaves API errors to the client', async () => {
  let listener;
  const origin = 'https://phone.test';
  const cache = { match: async () => new Response('cached shell'), put: assert.fail };
  loadWorker({
    self: { location: { origin }, registration:{scope:origin+'/m/'}, addEventListener(name, fn) { if (name === 'fetch') listener = fn; } },
    URL, Response, caches: { open: async () => cache }, fetch: async () => new Response('', { status: 503 }),
  });
  let result;
  const request = path => listener({ request: new Request(origin + path), respondWith(p) { result = p; } });
  request('/api/m/v1/info');
  assert.equal(result, undefined);
  request('/m/');
  assert.equal(await (await result).text(), 'cached shell');
});

test('a tap navigates a suspended window, reopens an inert one and can read the session from the tag', async () => {
  const events = new Map(), calls = [], origin = 'https://phone.example', sessionId = 'session-locked';
  const target = origin+'/m/open/'+sessionId+'#session='+sessionId;
  let displayed, windows = [];
  const self = {
    location:{origin}, addEventListener:(name,handler)=>events.set(name,handler),
    registration:{scope:origin+'/m/',showNotification:async (title,options)=>{displayed = options;}},
    clients:{matchAll:async()=>windows, openWindow:async url=>{calls.push(['open',url]);}},
  };
  const caches = {open:async name=>({
    keys:async()=>[], put:async (key,res)=>{calls.push([name,await res.text()]);},
  })};
  loadWorker({
    self,URL,Response,caches,crypto:globalThis.crypto,MessageChannel,setTimeout,clearTimeout,
  });
  async function dispatch(name, fields) {
    let result; events.get(name)({...fields, waitUntil:work=>{result=work;}});
    await result;
  }
  await dispatch('push',{data:{json:()=>({title:'计划等待评审',sessionId})}});
  assert.equal(displayed.data.sessionId,sessionId);
  const manifest = JSON.parse(readFileSync(new URL('../public/app.webmanifest',import.meta.url),'utf8'));
  assert.equal(displayed.icon, manifest.icons.find(icon => icon.sizes === '192x192').src);
  assert.equal(displayed.badge, '/m/whale-badge.png');
  assert.ok(JSON.parse(calls[0][1]).review);
  const notification = {tag:displayed.tag,close(){}};
  calls.length=0;
  await dispatch('notificationclick',{notification});
  assert.deepEqual(calls,[['replica-notification-opens',sessionId],['open',target]]);
  const window={url:origin+'/m/',visibilityState:'hidden',navigate:async url=>{
    calls.push(['navigate',url]); return {focus:async()=>calls.push(['focus'])};
  }};
  windows=[window]; calls.length=0;
  await dispatch('notificationclick',{notification});
  assert.deepEqual(calls,[['replica-notification-opens',sessionId],['navigate',target],['focus']]);
  window.navigate=async()=>{throw Error('provisional window');}; calls.length=0;
  await dispatch('notificationclick',{notification});
  assert.deepEqual(calls,[['replica-notification-opens',sessionId],['open',target]]);
  window.visibilityState='visible'; window.postMessage=(data,ports)=>ports[0].postMessage(data.sessionId);
  window.focus=async()=>calls.push(['focus']); calls.length=0;
  await dispatch('notificationclick',{notification});
  assert.deepEqual(calls,[['replica-notification-opens',sessionId],['focus']]);
  displayed=null; calls.length=0;
  await dispatch('push',{notification:{title:'计划等待评审',tag:notification.tag,data:{sessionId}}});
  assert.equal(displayed,null); assert.ok(JSON.parse(calls[0][1]).review);
  windows=[]; calls.length=0;
  await dispatch('notificationclick',{notification:{data:{sessionId:'https://example.net/other'},close(){}}});
  assert.deepEqual(calls,[['open',origin+'/m/']]);
});


test('lock-screen click uses the sending computer even if the browser preserves only the tag', async()=>{
  const origin='https://phone.example', host='a'.repeat(43),other='b'.repeat(43),session='session-across';
  for (const scoped of [false,true]) {
    const events=new Map(),clicked=[],receipts=[];
    const scope=origin+(scoped?'/m/push-host/'+host+'/':'/m/');
    loadWorker({self:{location:{origin},registration:{scope},addEventListener:(name,fn)=>events.set(name,fn),
      clients:{matchAll:async()=>[],openWindow:async url=>{clicked.push(new URL(url));}}},
      caches:{open:async()=>({put:async (_,r)=>receipts.push(JSON.parse(await r.text()))})},
      URL,Response,crypto:globalThis.crypto,MessageChannel,setTimeout,clearTimeout});
    let work;
    events.get('notificationclick')({notification:{tag:'dsh:'+session+':'+(scoped?other:host)+':reply',close(){}},
      waitUntil:p=>{work=p;}});
    await work;
    assert.equal(clicked[0].pathname,'/m/open/'+session);
    assert.equal(clicked[0].searchParams.get('computer'),host);
    assert.deepEqual(receipts,[{sessionId:session,hostId:host}]);
  }
});
