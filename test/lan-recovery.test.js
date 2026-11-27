import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createLanHandler } from '../lib/lan-proxy.js';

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
  proxy.on('request', createLanHandler({ origin: base, fixed: null, candidates: () => candidates,
    expectedKey: () => 'paired-host', log() {} }));
  for (const path of ['/m', '/m/', '/m/sw.js', '/m/app.js?v=old']) {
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
});

test('installed PWA keeps its cached homepage on 503 and leaves API errors to the client', async () => {
  let listener;
  const origin = 'https://phone.test';
  const cache = { match: async () => new Response('cached shell'), put: assert.fail };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: { location: { origin }, addEventListener(name, fn) { if (name === 'fetch') listener = fn; } },
    URL, Response, caches: { open: async () => cache }, fetch: async () => new Response('', { status: 503 }),
  });
  let result;
  const request = path => listener({ request: new Request(origin + path), respondWith(p) { result = p; } });
  request('/api/m/v1/info');
  assert.equal(result, undefined);
  request('/m/');
  assert.equal(await (await result).text(), 'cached shell');
});

test('点通知时优先聚焦现有 PWA，关闭时打开目标会话深链',async () => {
  const origin='https://phone.example',handlers={},opened=[],delivered=[];
  let windows=[];
  runInNewContext(readFileSync(new URL('../public/sw.js',import.meta.url),'utf8'),{
    URL,self:{location:{origin},addEventListener:(name,fn)=>{handlers[name]=fn;},
      clients:{matchAll:async()=>windows,openWindow:async url=>opened.push(url)}}
  });
  async function tap() {
    let done;
    handlers.notificationclick({notification:{data:{sessionId:'session-example'},close(){}},waitUntil:p=>{done=p;}});
    await done;
  }
  windows=[{url:origin+'/m/',postMessage:m=>delivered.push(m.sessionId),focus:async()=>delivered.push('focus')}];
  await tap(); assert.deepEqual(delivered,['session-example','focus']);assert.deepEqual(opened,[]);
  windows=[];await tap();assert.deepEqual(opened,['/m/#session=session-example']);
});
