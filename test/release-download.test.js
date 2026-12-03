import assert from 'node:assert/strict';
import test from 'node:test';
import {downloadFile} from '../lib/release-download.js';

const origin='https://github.com/Suntset9/dsh-mobile-replica/releases/download/v0.24.11/test.tgz';
const asset='https://release-assets.githubusercontent.com/github-production-release-asset/test';
const reset=()=>new TypeError('fetch failed',{cause:Object.assign(new Error('reset'),{code:'ECONNRESET'})});

test('a truncated GitHub transfer retries the original URL, follows fresh redirects and discards partial bytes',async()=>{
  const calls=[];
  let attempt=0;
  const read=async(url,options)=>{
    calls.push(url);
    assert.equal(options.redirect,'manual');assert.equal(options.credentials,'omit');assert.equal(options.headers.Authorization,undefined);
    if (url===origin) {
      attempt++;
      if (attempt===1) return new Response(null,{status:503});
      return new Response(null,{status:302,headers:{location:'./second'}});
    }
    if (url.endsWith('/second')) return new Response(null,{status:307,headers:{location:asset+'?attempt='+attempt}});
    if (attempt===2) {
      let started=false;
      return new Response(new ReadableStream({pull(controller) {
        if (started) controller.error(reset());
        else {started=true;controller.enqueue(Uint8Array.of(99));}
      }}));
    }
    return new Response(Uint8Array.of(1,2));
  };
  assert.deepEqual(await downloadFile(origin,2,read),Buffer.from([1,2]));
  assert.equal(attempt,3);assert.equal(calls.at(-1),asset+'?attempt=3');assert.equal(calls.length,7);
});

test('repeated connection resets report the socket code after three attempts',async()=>{
  let calls=0;
  await assert.rejects(downloadFile(origin,10,async()=>{calls++;throw reset();}),/fetch failed.*ECONNRESET/);
  assert.equal(calls,3);
});

test('permanent errors, oversized bodies and unsupported redirects fail without a retry',async()=>{
  const fixtures=[
    [()=>new Response(null,{status:404}),/HTTP 404/],
    [()=>new Response('123',{headers:{'content-length':'3'}}),/大小/],
    [()=>new Response(Uint8Array.of(1,2,3)),/大小/],
    [()=>new Response(null,{status:302}),/缺少/],
    ...['http://github.com/file','https://example.net/file','https://user@github.com/file',
        'https://release-assets.githubusercontent.com.example.net/','https://github.com:444/file'].map(location=>
      [()=>new Response(null,{status:302,headers:{location}}),/不受支持/]),
  ];
  for(const [response,message] of fixtures) {
    let calls=0;
    await assert.rejects(downloadFile(origin,2,async()=>{calls++;return response();}),message);
    assert.equal(calls,1);
  }
  let redirects=0;
  await assert.rejects(downloadFile(origin,2,async()=>{
    redirects++;return new Response(null,{status:302,headers:{location:origin}});
  }),/跳转次数/);
  assert.equal(redirects,6);
});
