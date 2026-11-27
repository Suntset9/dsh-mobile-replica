import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, rm, symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {cachedBody} from '../public/offline-history.js';
import {projectGit} from '../lib/project-git.js';
import {pullReview} from '../lib/pull-review.js';
import {marketJobs} from '../lib/market-jobs.js';
import {recentConversationText} from '../lib/host-preferences.js';
import {credentialRefs} from '../lib/credential-refs.js';
import {MobileClient} from '../public/client.js';

test('旁问只携带 12 条以内已送达的正文，跳过思考、工具及附件',()=>{
  const event = text => ({type:'assistant/message',data:{message:{content:[
    {type:'thinking',text:'hidden'}, {type:'tool-call',name:'secret'}, {type:'image',id:'bytes'}, {type:'text',text} ]}}});
  const rows = recentConversationText([...Array.from({length:15},(_,i)=>event(String(i))),
    {type:'user/message',data:{source:{kind:'tool'},content:[{type:'text',text:'private'}]}}]);
  assert.deepEqual(rows.map(r=>r.text),Array.from({length:12},(_,i)=>String(i+3)));
  assert.ok(recentConversationText(Array.from({length:15},()=>event('a'.repeat(5000))))
    .reduce((n,r)=>n+r.text.length,0) <= 16000);
});
test('宿主凭据不回传密钥，不修改宿主声明为只读的引用',async()=>{
  const ctx={get:k=>k==='credentials'?{describe:()=>({configured:true,writable:false,source:'env',value:'hidden'})}:null};
  assert.deepEqual(await credentialRefs(ctx,'describe',{refs:['TOKEN','TOKEN']}),
    {items:[{ref:'TOKEN',configured:true,writable:false,source:'env'}]});
  await assert.rejects(credentialRefs(ctx,'set',{ref:'TOKEN',value:'new',confirm:true}),{status:403});
  await assert.rejects(credentialRefs(ctx,'describe',{refs:['bad/name']}),{status:400});
});
test('上传期间切换配对设备会停止原上传',async()=>{
  const phone=new MobileClient();phone.device={host:'mac1',id:'phone1'};
  const calls=[];
  phone.call=async action=>{
    calls.push(action);
    if(action==='upload/begin') return {uploadId:'a',chunkSize:1};
    if(action==='upload/chunk') phone.device={host:'mac2',id:'phone2'};
  };
  await assert.rejects(phone.upload('probe',new Uint8Array([1,2])),/配对设备已变化/);
  assert.deepEqual(calls,['upload/begin','upload/chunk']);
});

test('离线正文合并分页、保留相同事件的两个片段并控制大小',()=>{
  const row=(seq,text)=>({seq,role:'assistant',text});
  const old=[row(1,'older'),row(8,'stale one')], part=[row(8,'part 1'),row(8,'part 2')];
  assert.deepEqual(cachedBody(old,part,[{start:7,end:8}]),[old[0],...part]);
  assert.deepEqual(cachedBody(old,[],[{start:0,end:9}]),[]);
  assert.equal(cachedBody([],Array.from({length:900},(_,i)=>row(i,String(i))),[]).length,600);
  assert.ok(cachedBody([],[row(1,'a'.repeat(800000))],[])[0].text.length <= 512*1024);
});

test('选择子仓库与指定提交的变更，不越过登记目录',async t=>{
  const area=await mkdtemp(join(tmpdir(),'replica-repos-'));t.after(()=>rm(area,{recursive:true,force:true}));
  const project=join(area,'workspace'), repo=join(project,'src'),outside=join(area,'outside');
  await mkdir(repo,{recursive:true});await mkdir(outside);await symlink(outside,join(project,'linked'));
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'});
  git('init','-q');await writeFile(join(repo,'first.txt'),'line one\n');git('add','first.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','First change');
  const request=(op,d)=>projectGit(project,op,d,area);
  assert.ok((await request('repositories',{})).entries.some(e=>e.path==='src' && e.repository));
  const {items}=await request('history',{repo:'src'});
  const detail=await request('commit-detail',{repo:'src',commit:items[0].id});assert.match(detail.text,/\+line one/);
  await assert.rejects(request('history',{repo:'linked'}),{status:403});
  await assert.rejects(request('commit-detail',{repo:'src',commit:'--all'}),{status:400});
});

test('评审草稿、回复和解决讨论绑定当前 PR、作者与提交',async()=>{
  let pending=null, owner='PR', queries=[];
  const gh=async args=>{
    if(args[0]==='pr')return JSON.stringify({id:'PR',headRefOid:'head123',files:[{path:'a.txt'}]});
    const text=args.find(a=>a.startsWith('query=')).slice(6);queries.push([text,args]);
    const reviews={nodes:pending?[{id:pending,viewerDidAuthor:true}]:[]};
    let data;
    if(text.startsWith('query') && text.includes('reviewThreads'))data={node:{reviews,reviewThreads:{nodes:[],pageInfo:{hasNextPage:false}}}};
    else if(text.startsWith('query') && text.includes('viewerDidAuthor'))data={node:{reviews}};
    else if(text.startsWith('query'))data={node:{pullRequest:{id:owner},viewerCanReply:true,viewerCanResolve:true,viewerCanUnresolve:true,comments:{nodes:[],pageInfo:{hasNextPage:false}}}};
    else if(text.includes('addPullRequestReview(input')) {pending='mine';data={addPullRequestReview:{pullRequestReview:{id:pending}}};}
    else data={ok:true};
    return JSON.stringify({data});
  };
  const run=(op,extra={})=>pullReview(gh,'pr-'+op,{number:2,head:'head123',confirm:true,...extra});
  assert.equal((await run('discussions')).pending,null);
  await assert.rejects(run('line-draft',{path:'other.txt',line:1,side:'LEFT',text:'one'}),{status:400});
  await run('line-draft',{path:'a.txt',line:3,side:'RIGHT',text:'请解释'});assert.equal((await run('discussions')).pending,'mine');
  await assert.rejects(run('submit-draft',{review:'not-mine',event:'COMMENT',text:'ok'}),{status:409});
  await run('submit-draft',{review:'mine',event:'COMMENT',text:'好了'});
  for(const op of ['reply','resolve','unresolve'])await run(op,{thread:'thread1',text:'one'});
  owner='another-PR';await assert.rejects(run('resolve',{thread:'thread1'}),{status:409});
  await assert.rejects(run('update-branch',{head:'stale'}),{status:409});await run('update-branch');
  assert.ok(queries.some(([q,args])=>q.includes('expectedHeadOid') && args.includes('head=head123')));
  assert.ok(queries.some(([q,args])=>q.includes('addPullRequestReviewThread(input') && args.includes('line=3') && args.includes('id=mine')));
});

test('市场任务按设备恢复、去重，宿主确认取消后才结束',async()=>{
  const settings=new Map(), store={setting(k,v){if(v!==undefined)settings.set(k,v);return settings.get(k);}};
  const handlers=new Map();let cancelNative, nativeId, release;
  const ctx={on(n,fn){handlers.set(n,fn);return ()=>handlers.delete(n);},
    get(){return {async cancelInstall(id){cancelNative=id;release({application:'cancelled'});return {status:'cancelled'};}};}};
  const jobs=marketJobs(ctx,store), d={requestId:crypto.randomUUID(),name:'demo',version:'1.0.0',index:'https://example.test/index'};
  const run=id=>{nativeId=id;return new Promise(ok=>{release=ok;});};
  assert.equal(jobs.start(d,'phone',run).state,'running');await Promise.resolve();
  assert.equal(jobs.start(d,'phone',()=>{throw Error('duplicate');}).state,'running');
  assert.deepEqual(jobs.list('other'),[]);await assert.rejects(jobs.cancel(d.requestId,'other'),{status:404});
  handlers.get('plugin-manager/install-state')({requestId:nativeId,phase:'installing'});
  assert.equal(jobs.get(d.requestId,'phone').phase,'installing');
  assert.equal(marketJobs(ctx,store).get(d.requestId,'phone').state,'unknown');
  await jobs.cancel(d.requestId,'phone');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cancelNative,nativeId);assert.equal(jobs.get(d.requestId,'phone').state,'cancelled');
});
