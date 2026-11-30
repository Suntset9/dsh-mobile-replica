import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createPush } from '../lib/push.js';

// 冒充浏览器那一侧：按 RFC 8291 把自己的密钥交给网关，再把收到的密文解回来。
// 这个用例不联网，验证的是「VAPID 头 + aes128gcm 载荷」这套字节到底对不对。
function browserSubscription() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    endpoint: 'https://web.push.apple.com/send/abc',
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    private: ecdh.getPrivateKey(),
    auth,
  };
}

function decrypt(subscription, body) {
  const salt = body.subarray(0, 16);
  const idLength = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idLength);
  const sealed = body.subarray(21 + idLength);
  const shared = (() => {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(subscription.private);
    return ecdh.computeSecret(asPublic);
  })();
  const uaPublic = Buffer.from(subscription.keys.p256dh, 'base64url');
  const hkdf = (ikm, info, length) => Buffer.from(hkdfSync('sha256', ikm, salt, info, length));
  const ikm = Buffer.from(hkdfSync('sha256', shared, subscription.auth,
    Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const cek = hkdf(ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  // 末字节 0x02 是「最后一条记录」标记，不属于正文。
  return plain.subarray(0, plain.length - 1).toString('utf8');
}

test('推送载荷能被浏览器那一侧解开（aes128gcm + VAPID）', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'push-'));
  const hostId = randomBytes(32).toString('base64url');
  const push = createPush({ stateRoot, hostId });
  const browser = browserSubscription();
  push.subscribe({ endpoint: browser.endpoint, keys: browser.keys, agent: 'iPhone' });
  assert.equal(push.count(), 1);

  const captured = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (endpoint, options) => {
    captured.push({ endpoint, options });
    return new Response('', { status: 201 });
  };
  try {
    const result = await push.notify({ title: '会话有新回复', body: '好了，改完了。', sessionId: 'session-1' });
    assert.deepEqual(result, { sent: 1, dead: 0, total: 1 });
    await push.notify({ title: '第二条' });
  } finally {
    globalThis.fetch = original;
  }

  const [{ options }] = captured;
  const header = options.headers;
  assert.equal(header['Content-Encoding'], 'aes128gcm');
  assert.match(header.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  assert.equal(captured[1].options.headers.Authorization, header.Authorization);
  const [protectedHeader, claim, signature] = header.Authorization.slice(8).split(',')[0].split('.');
  const jwt = JSON.parse(Buffer.from(claim, 'base64url'));
  assert.equal(jwt.sub, process.env.REPLICA_PUSH_CONTACT || 'https://github.com/Suntset9');
  assert.equal(jwt.aud, new URL(browser.endpoint).origin);
  assert.ok(jwt.exp * 1000 > Date.now() && jwt.exp * 1000 < Date.now() + 86400000);
  const point = Buffer.from(push.publicKey(), 'base64url');
  const publicKey = createPublicKey({ format: 'jwk', key: { kty:'EC', crv:'P-256',
    x:point.subarray(1,33).toString('base64url'), y:point.subarray(33).toString('base64url') } });
  assert.ok(verify('sha256', Buffer.from(protectedHeader + '.' + claim),
    {key:publicKey, dsaEncoding:'ieee-p1363'}, Buffer.from(signature, 'base64url')));
  const payload = JSON.parse(decrypt(browser, options.body));
  assert.equal(payload.title, '会话有新回复');
  assert.equal(payload.body, '好了，改完了。');
  assert.equal(payload.sessionId, 'session-1');
  assert.equal(payload.hostId,hostId);
});

test('测试推送只发给请求设备', async () => {
  const push=createPush({stateRoot:mkdtempSync(join(tmpdir(),'replica-device-push-'))});
  const endpoint='https://web.push.apple.com/send/';
  for (const device of ['phone','other']) push.subscribe({device,endpoint:endpoint+device,keys:browserSubscription().keys});
  const sent=[], original=globalThis.fetch;
  try {globalThis.fetch=async url=>{sent.push(url);return new Response(null,{status:201});};
    assert.equal(push.count('phone'),1);assert.equal(push.count('unknown'),0);
    assert.deepEqual(await push.notify({title:'测试'},'phone'),{sent:1,dead:0,total:1});
    assert.deepEqual(sent,[endpoint+'phone']);
  } finally {globalThis.fetch=original;}
});

test('reply and review use the same worker click path for Apple subscriptions registered by 0.21.3', async () => {
  const root = mkdtempSync(join(tmpdir(),'replica-click-push-'));
  const push = createPush({stateRoot:root});
  const browser = browserSubscription();
  push.subscribe({...browser, device:'iphone'});
  const file = join(root,'push','subscriptions.json'), entries = JSON.parse(readFileSync(file));
  entries[0].appOrigin = 'https://phone.example:3443';
  writeFileSync(file,JSON.stringify(entries));
  const original = globalThis.fetch, delivered = [];
  try {
    globalThis.fetch = async (_url,request) => {
      delivered.push(JSON.parse(decrypt(browser,request.body)));
      return new Response(null,{status:201});
    };
    const sessionId = 'session-locked';
    for (const [title,tag] of [['会话有新回复','reply-42'],['计划等待评审','question-1']]) {
      await push.notify({title,tag,sessionId},'iphone');
    }
    assert.deepEqual(delivered.map(m=>[m.sessionId,m.title,m.tag]),[
      [sessionId,'会话有新回复','reply-42'],[sessionId,'计划等待评审','question-1'],
    ]);
    assert.ok(delivered.every(m=>!('web_push' in m) && !('notification' in m)));
  } finally { globalThis.fetch = original; }
});

test('VAPID 公钥是 65 字节的未压缩点，重复创建不会换密钥', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'push-'));
  const first = createPush({ stateRoot });
  const key = first.publicKey();
  assert.equal(Buffer.from(key, 'base64url').length, 65);
  assert.equal(Buffer.from(key, 'base64url')[0], 4);
  assert.equal(createPush({ stateRoot }).publicKey(), key);
});

test('订阅去重、退订与失效订阅清理', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'push-'));
  const push = createPush({ stateRoot });
  const browser = browserSubscription();
  push.subscribe({ endpoint: browser.endpoint, keys: browser.keys });
  push.subscribe({ endpoint: browser.endpoint, keys: browser.keys });
  assert.equal(push.count(), 1);

  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 410 });
  try {
    const result = await push.notify({ title: 'x', body: 'y' });
    assert.deepEqual(result, { sent: 0, dead: 1, total: 1 });
  } finally {
    globalThis.fetch = original;
  }
  // 410 是「订阅已失效」——留着只会每次都失败，直接清掉。
  assert.equal(push.count(), 0);

  assert.throws(() => push.subscribe({ endpoint: 'http://insecure.test/x', keys: browser.keys }), /https/);
  assert.throws(() => push.subscribe({ endpoint: 'https://x.test/a' }), /订阅信息不完整/);
});
