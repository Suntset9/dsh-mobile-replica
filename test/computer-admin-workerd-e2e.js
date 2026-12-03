import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { directoryOrigin, directoryPath, digestToken } from '../public/computer-routes.js';
import { chatOwner } from '../public/admin-chat-policy.js';
import { newIdentity, publicText } from '../public/protocol.js';

// Set REPLICA_WRANGLER_PATH to the Wrangler CLI path to use its bundled Miniflare.
const require = createRequire(process.env.REPLICA_WRANGLER_PATH || import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = require('miniflare');
const { outputFiles } = await build({
  entryPoints: ['cloud/worker.js'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
let challenge;
let codeAccepted = false;
const token = () => randomBytes(32).toString('base64url');
const writer = token(), host = token(), generation = token(), slot = await digestToken(writer);
const options = {
  name: 'registry',
  modules: true,
  script: outputFiles[0].text,
  compatibilityDate: '2026-09-01',
  cf: false,
  routes: [directoryOrigin + '/*'],
  durableObjects: { COMPUTERS: { className: 'ComputerDirectory', useSQLite: true } },
  bindings: {
    ADMIN_GITHUB_USER_ID: chatOwner.id,
    ADMIN_GITHUB_CLIENT_ID: 'fixture',
    ADMIN_GITHUB_SECRET: 'test-app-secret',
    OWNER_SLOT: slot,
  },
  async outboundService(request) {
    if (request.url === 'https://github.com/login/oauth/access_token') {
      const params = new URLSearchParams(await request.text());
      assert.equal(params.get('client_secret'), 'test-app-secret');
      const expected = createHash('sha256').update(params.get('code_verifier')).digest('base64url');
      assert.equal(expected, challenge);
      codeAccepted = true;
      return Response.json({ access_token: 'github-fixture-access-token' });
    }
    assert.equal(request.url, 'https://api.github.com/user');
    assert.equal(request.headers.get('Authorization'), 'Bearer github-fixture-access-token');
    return Response.json({ id: Number(chatOwner.id), login: 'test-owner' });
  },
};

const runtime = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
try {
  const worker = await runtime.getWorker('registry');
  const request = (path, init) => worker.fetch(directoryOrigin + '/directory/v1/admin' + path, { redirect: 'manual', ...init });
  const start = await request('/github/start');
  assert.equal(start.status, 303);
  const authorize = new URL(start.headers.get('Location'));
  challenge = authorize.searchParams.get('code_challenge');
  const state = authorize.searchParams.get('state');
  const flow = start.headers.get('Set-Cookie').split(';')[0];
  const end = await request('/github/callback?code=workerd-fixture-code&state=' + state, { headers: { Cookie: flow } });
  assert.ok(codeAccepted, 'workerd reached the OAuth token exchange');
  assert.equal(end.status, 303);
  assert.equal(end.headers.get('Location'), directoryOrigin + '/admin');

  const header = end.headers.getSetCookie().find(value => value.startsWith('__Host-dsh-admin='));
  assert.ok(header, 'workerd maintained both Set-Cookie headers');
  const session = header.split(';')[0];
  const response = await request('', { headers: { Cookie: session } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).login, 'test-owner');

  const writerHeaders = { Authorization:'Bearer ' + writer, 'Content-Type':'application/json' };
  const ownerHeaders = { Cookie:session, Origin:directoryOrigin, 'Content-Type':'application/json' };
  const entry = directoryOrigin + directoryPath + slot;
  const register = await worker.fetch(entry, {
    method:'PUT', headers:writerHeaders, body:JSON.stringify({stamp:Date.now(),
      delegateHash:await digestToken(token()), box:{iv:'a'.repeat(16), data:'b'.repeat(64)},
      machine:{fingerprint:host, engine:'codex', name:'Fixture Mac'},
      adminChat:{owner:chatOwner.id, origin:directoryOrigin, generation}}),
  });
  assert.equal(register.status, 200);
  const publicKey = await publicText((await newIdentity()).publicKey);
  const grantResponse = await request('/' + slot + '/chat', {
    method:'POST', headers:ownerHeaders, body:JSON.stringify({host, publicKey}),
  });
  assert.equal(grantResponse.status, 200);
  const {grant, validForMs} = await grantResponse.json();
  assert.ok(validForMs > 0 && validForMs <= 300000);
  const check = () => worker.fetch(entry + '/verify-chat', {method:'POST', headers:writerHeaders,
    body:JSON.stringify({grant, host, publicKey, generation})});
  const accepted = await check();
  assert.equal(accepted.status, 200);
  assert.ok((await accepted.json()).validForMs <= 30000);

  const oldWriter = token(), oldSlot = await digestToken(oldWriter), stamp = Date.now();
  const oldHeaders = {Authorization:'Bearer ' + oldWriter, 'Content-Type':'application/json'};
  const oldEntry = directoryOrigin + directoryPath + oldSlot;
  const oldHeartbeat = {method:'PUT', headers:oldHeaders, body:JSON.stringify({stamp, delegateHash:await digestToken(token()),
    box:{iv:'a'.repeat(16),data:'b'.repeat(64)}})};
  const change = action => request('/' + oldSlot + '/' + action, {method:'POST',headers:ownerHeaders,body:'{}'});
  assert.equal((await worker.fetch(oldEntry,oldHeartbeat)).status, 403);
  assert.equal((await change('approve')).status, 200);
  assert.equal((await worker.fetch(oldEntry,oldHeartbeat)).status, 200);
  assert.equal((await change('remove')).status, 409);
  assert.equal((await worker.fetch(oldEntry + '/stopped', {method:'POST',headers:oldHeaders,body:JSON.stringify({stamp})})).status, 200);
  assert.equal((await change('remove')).status, 200);
  assert.equal((await worker.fetch(oldEntry,oldHeartbeat)).status, 403);
  const afterRemoval = await (await request('',{headers:{Cookie:session}})).json();
  assert.deepEqual(afterRemoval.services.map(s=>s.id), [slot]);
  assert.equal((await check()).status, 200);

  const logout = await request('/logout', {
    method: 'POST',
    headers: { Cookie: session, Origin: directoryOrigin, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(logout.status, 200);
  assert.equal((await request('', { headers: { Cookie: session } })).status, 401);
  assert.equal((await check()).status, 401);
  console.log('PASS workerd OAuth, SQLite session, gateway-bound chat grant, cookies and logout revocation.');
} finally {
  await runtime.dispose();
}
