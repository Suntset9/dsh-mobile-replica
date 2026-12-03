import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import worker from '../cloud/worker.js';
import { digestToken, directoryOrigin } from '../public/computer-routes.js';
import { fleetFixture } from './fixtures/computer-fleet.js';

const random = () => randomBytes(32).toString('base64url');
const cookiePair = cookie => cookie.split(';')[0];

test('GitHub callback pins the numeric owner and PKCE, issues independent expiring sessions, and rejects cross-origin writes',async t => {
  const {call,env,values,parent,parentWriter,heartbeat,grant,box} = await fleetFixture();
  Object.assign(env,{ADMIN_GITHUB_USER_ID:'123456',ADMIN_GITHUB_CLIENT_ID:'test-client',ADMIN_GITHUB_SECRET:'test-secret'});
  assert.equal((await call('admin','GET',parentWriter)).status,401);
  let expected, profileId=123456, exchanged=0;
  const codes=new Set();
  t.mock.method(globalThis,'fetch',async (url,opt) => {
    assert.equal(opt.redirect,'manual');
    if (url === 'https://github.com/login/oauth/access_token') {
      ++exchanged;
      const verifier = opt.body.get('code_verifier'), code = opt.body.get('code');
      assert.equal(createHash('sha256').update(verifier).digest('base64url'),expected);
      assert.equal(opt.body.get('client_secret'),'test-secret');
      assert.equal(opt.body.get('redirect_uri'),directoryOrigin+'/directory/v1/admin/github/callback');
      if (codes.has(code)) return Response.json({error:'bad_verification_code'});
      codes.add(code); return Response.json({access_token:'fixture-access-token'});
    }
    assert.equal(url,'https://api.github.com/user'); assert.equal(opt.headers.Authorization,'Bearer fixture-access-token');
    return Response.json({id:profileId,login:'same-visible-name'});
  });
  async function login() {
    const start=await call('admin/github/start','GET');
    assert.equal(start.status,303);
    const github=new URL(start.headers.get('location'));
    assert.equal(github.origin,'https://github.com'); assert.equal(github.searchParams.get('code_challenge_method'),'S256');
    expected=github.searchParams.get('code_challenge');
    const flow=cookiePair(start.headers.getSetCookie()[0]), state=github.searchParams.get('state'), code=random();
    assert.ok(!flow.includes(state)); assert.ok(!github.searchParams.has('client_secret'));
    const cb=(st,ck)=>call('admin/github/callback?code='+code+'&state='+st,'GET',null,null,ck ? {Cookie:ck} : {});
    const before=exchanged;
    assert.match((await cb(state)).headers.get('Location'),/expired/);
    assert.match((await cb(random(),flow)).headers.get('Location'),/expired/);
    assert.equal(exchanged,before);
    const response=await cb(state,flow);
    const session=response.headers.getSetCookie().find(s=>s.startsWith('__Host-dsh-admin='));
    assert.equal(new URL(response.headers.get('Location')).pathname,'/admin');
    if (!session) return response.headers.get('Location');
    assert.match(session,/HttpOnly/); assert.match(session,/Secure/); assert.match(session,/SameSite=Lax/);
    assert.match((await cb(state,flow)).headers.get('Location'),/expired/);
    return cookiePair(session);
  }
  profileId=789; assert.match(await login(),/denied/); profileId=123456;
  const first=await login(), other=await login(); assert.notEqual(first,other);
  const read=async cookie=>{
    const response=await call('admin','GET',null,null,{Cookie:cookie});
    assert.equal(response.status,200); assert.match(response.headers.get('cache-control'),/no-store/);
    const value=await response.json(); assert.equal(value.login,'same-visible-name'); return value.services;
  };
  const post=(action,data={},cookie=first,origin=directoryOrigin)=>call('admin/'+action,'POST',null,data,{Cookie:cookie,Origin:origin,'Content-Type':'application/json'});
  assert.deepEqual(await read(first),[]);
  assert.equal((await heartbeat()).status,200);
  const writer=random(), id=await digestToken(writer), stamp=Date.now(), meta={name:'Office Windows',engine:'codex',platform:'win32',version:'0.4.1'};
  const data={box,delegateHash:await digestToken(random()),stamp,machine:{...meta,path:'private-workspace'}};
  assert.equal((await call(id,'PUT',writer,data)).status,403);
  assert.equal((await call(id,'GET')).status,404);
  let candidate=(await read(other)).find(s=>s.id===id);
  assert.equal(candidate.registration,'pending');assert.equal(candidate.name,meta.name); assert.equal(candidate.engine,'codex');
  for(const field of ['box','path','delegateHash']) assert.ok(!(field in candidate));
  const candidateFingerprint=random(), priorSeen=candidate.seen;
  const identity={name:'本地名称',engine:'codex',fingerprint:candidateFingerprint};
  assert.equal((await post(id+'/identify',identity)).status,200);
  assert.equal((await post(id+'/identify',{...identity,fingerprint:random()})).status,409);
  candidate=(await read(other)).find(s=>s.id===id);
  assert.equal(candidate.name,meta.name);assert.equal(candidate.fingerprint,candidateFingerprint);
  assert.equal(candidate.seen,priorSeen);assert.equal(candidate.registration,'pending');assert.equal(candidate.published,false);
  assert.equal((await call(id,'GET')).status,404);
  assert.equal((await post(id+'/approve',{},first,'https://other.example')).status,403);
  assert.equal((await call('admin/'+id+'/approve','POST',null,{}, {Cookie:first})).status,403);
  assert.equal((await post(id+'/approve')).status,200);
  candidate=(await read(other)).find(s=>s.id===id); assert.equal(candidate.registration,'approved'); assert.equal(candidate.published,false);
  assert.equal((await call(id,'PUT',writer,data)).status,200);
  assert.equal((await read(first)).find(s=>s.id===id).fingerprint,candidateFingerprint);
  assert.deepEqual(Object.keys(await (await call(id,'GET')).json()).sort(),['box','stamp']);
  assert.equal((await post(id+'/rename',{alias:'工作机'})).status,200);
  assert.equal((await read(other)).find(s=>s.id===id).alias,'工作机');
  assert.equal((await call(id+'/stopped','POST',writer,{stamp})).status,200);
  assert.ok((await read(first)).find(s=>s.id===id).stopped);
  assert.equal((await post(id+'/disable')).status,200);
  assert.equal((await post(id+'/identify',identity)).status,409);
  assert.equal((await call(id+'/allow','POST',grant,undefined,{'X-Directory-Parent':parent})).status,403);
  assert.equal((await call(id,'GET')).status,404);
  assert.equal((await call(id,'PUT',writer,{...data,stamp:stamp+1})).status,403);
  assert.equal((await call(id+'/lan-dns','POST',writer,{action:'addresses',addresses:[]})).status,403);
  assert.equal((await post(id+'/restore',{},other)).status,200);
  assert.equal((await call(id,'PUT',writer,{...data,stamp:stamp+2,machine:undefined})).status,200);
  const restored=(await read(first)).find(s=>s.id===id);
  assert.equal(restored.name,meta.name);assert.equal(restored.stopped,0);
  assert.equal((await post(parent+'/disable')).status,409);
  const verifiedId=random();
  const report={name:'已配对的电脑',engine:'dsh',fingerprint:verifiedId,platform:'win32',version:'9.9.9'};
  const originalRoute=values.get('route:'+parent);
  assert.equal((await call('admin/'+parent+'/identify','POST',null,report,{Origin:directoryOrigin,'Content-Type':'application/json'})).status,401);
  assert.equal((await post(parent+'/identify',{...report,fingerprint:'短编号'})).status,400);
  assert.equal((await post(parent+'/identify',report)).status,200);
  assert.equal((await post(parent+'/identify',{...report,fingerprint:random()})).status,409);
  assert.equal((await post(parent+'/identify',{...report,name:'覆盖已有名称'})).status,200);
  const identified=values.get('route:'+parent);
  assert.deepEqual(identified.meta,{name:report.name,engine:report.engine,fingerprint:verifiedId});
  assert.equal(identified.stamp,originalRoute.stamp);
  assert.deepEqual(identified.box,originalRoute.box);
  assert.equal((await call(parent+'/identity','POST',writer,meta)).status,403);
  assert.equal((await call(parent+'/identity','POST',grant,{name:'Home Mac',engine:'dsh'})).status,200);
  assert.equal((await call(parent+'/identity','POST',grant,{name:'Forged replacement'})).status,200);
  assert.equal((await read(first)).find(s=>s.owner).name,report.name);
  assert.equal((await call(parent+'/identity','POST',parentWriter,{name:'Home Mac',engine:'dsh'})).status,200);
  assert.equal((await read(first)).find(s=>s.owner).name,'Home Mac');
  const exfil=await call('admin','GET',null,null,{Cookie:first,Origin:'https://other.example'});
  assert.equal(exfil.status,403);assert.ok(!exfil.headers.has('Access-Control-Allow-Origin'));
  assert.equal((await post('logout')).status,200);
  assert.equal((await call('admin','GET',null,null,{Cookie:first})).status,401);
  await read(other);
  const key='admin-session:' + await digestToken(other.slice(other.indexOf('=')+1));
  values.get(key).until=Date.now()-1;
  assert.equal((await call('admin','GET',null,null,{Cookie:other})).status,401);
});

test('the domain serves an admin landing and original PWA as separate entries',async()=>{
  const {env}=await fleetFixture();
  env.ASSETS={fetch:req=>new Response(new URL(req.url).pathname)};
  const home=await worker.fetch(new Request(directoryOrigin+'/'),env);
  assert.equal(home.status,302); assert.equal(home.headers.get('Location'),directoryOrigin+'/m/');
  for(const [address,file] of [['/admin','/m/admin.html'],['/admin/','/m/admin.html'],['/admin/conversation','/m/index.html'],['/admin/chat','/m/index.html'],['/m/','/m/index.html'],['/m/open/session-fixture','/m/index.html']]) {
    const res=await worker.fetch(new Request(directoryOrigin+address),env);
    assert.equal(res.status,200);assert.equal(await res.text(),file);
  }
});
