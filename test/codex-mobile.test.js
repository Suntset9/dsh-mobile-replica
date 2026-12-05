import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApprovals } from '../lib/approvals.js';
import { codexHost } from '../lib/codex/host.js';
import { projectFor } from '../lib/codex/desktop-history.js';
import { startChatgptDns } from '../lib/codex/chatgpt-dns.js';
import { changeQueueDraft, outbox, tabDatabase } from '../public/outbox.js';
import { randomUUID } from 'node:crypto';

test('the optional ChatGPT resolver requires a local credential and rejects unrelated CONNECT targets', async (t) => {
  const dns = await startChatgptDns();
  t.after(() => dns.close());
  const proxy = new URL(dns.url);
  assert.equal(proxy.hostname, '127.0.0.1');
  const auth = 'Basic ' + Buffer.from(proxy.username + ':' + proxy.password).toString('base64');
  function connect(target, authorization) {
    return new Promise((resolve, reject) => {
      const request = http.request({
        host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: target, agent: false,
        headers: authorization ? { 'Proxy-Authorization': authorization } : {},
      });
      request.once('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
      request.once('error', reject);
      request.end();
    });
  }
  assert.equal(await connect('chatgpt.com:443'), 407);
  assert.equal(await connect('chatgpt.com:443', 'Basic wrong'), 407);
  for (const target of ['127.0.0.1:443', 'chatgpt.com.example.org:443', 'api.openai.com:22'])
    assert.equal(await connect(target, auth), 403);
});

async function fixture(t, config = {}, managed = {}) {
  const root = await mkdtemp(join(tmpdir(), 'codex-adapter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rpc = new EventEmitter();
  const approvals = createApprovals();
  t.after(() => approvals.close());
  const calls = [];
  const queued = [];
  let history = [],
    interruptedSend;
  rpc.call = async (method, params) => {
    calls.push({ method, params });
    if (method === 'config/read') return {config};
    if (method === 'configRequirements/read') return {requirements:{models:{newThread:managed}}};
    if (method === 'thread/start' || method === 'thread/resume')
      return { thread: { id: 'native', turns: history } };
    if (method === 'turn/start') {
      if (interruptedSend) throw interruptedSend;
      return { turn: { id: 'turn-one' } };
    }
    if (method === 'turn/steer' || method === 'turn/interrupt') return {};
    if (method === 'thread/queue/add') {
      const row = {...params,id:'q-'+params.clientUserMessageId};
      queued.push(row); return {submission:row};
    }
    if (method === 'thread/queue/list') return {data:structuredClone(queued)};
    if (method === 'thread/queue/delete' || method === 'thread/queue/start') {
      const pos = queued.findIndex(row=>row.id === params.queuedSubmissionId);
      if (pos < 0) return {deleted:false};
      queued.splice(pos,1);
      return method.endsWith('/start') ? {turn:{id:'next-'+params.queuedSubmissionId}} : {deleted:true};
    }
    if (method === 'thread/queue/update') {
      const row = queued.find(row=>row.id === params.queuedSubmissionId);
      row.input = params.input; return {submission:row};
    }
    if (method === 'thread/settings/update') return {};
    if (method === 'experimentalFeature/list') return {data:[{name:'fast_mode',enabled:true}]};
    if (method === 'model/list')
      return {
        data: [
          {
            id: 'alpha',
            model: 'alpha',
            displayName: 'Alpha',
            isDefault: true,
            defaultReasoningEffort: 'low',
            serviceTiers: [{id:'priority',name:'Fast',description:'1.5x speed, increased usage'}],
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
          },
        ],
      };
    throw new Error('unexpected RPC ' + method);
  };
  const host = codexHost({ rpc, root, workspaces: [root], sandbox: 'read-only', approvals });
  t.after(() => host.close());
  const chat = await host.create(root);
  const setHistory = (turns) => {
    history = turns;
  };
  const interruptSend = () => {
    interruptedSend = new Error('connection lost after writing');
  };
  return { root, rpc, approvals, calls, host, chat, setHistory, interruptSend };
}

test('Codex validates the registered workspace, model and effort and addresses the active turn for steering', async (t) => {
  const { root, host, chat, calls, rpc } = await fixture(t);
  await assert.rejects(host.create(join(root, 'other')), { status: 403 });
  await assert.rejects(host.history('arbitrary-native-id'), { status: 404 });
  await assert.rejects(host.selectModel(chat, { provider: 'codex', model: 'unknown' }), { status: 400 });
  await assert.rejects(
    host.selectModel(chat, { provider: 'codex', model: 'alpha', reasoningEffort: 'ultra' }),
    { status: 400 }
  );
  await host.selectModel(chat, { provider: 'codex', model: 'alpha', reasoningEffort: 'high' });
  assert.equal((await host.models(chat)).current.reasoningEffort, 'high');
  await host.send(chat, 'one', 'one', []);
  assert.equal(calls.find((c) => c.method === 'thread/start').params.sandbox, 'read-only');
  const turn = calls.find((c) => c.method === 'turn/start').params;
  assert.equal(turn.effort, 'high');
  assert.equal(turn.model, 'alpha');
  await host.send(chat, 'queued', 'queued', []);
  const [queued] = (await host.history(chat)).queue;
  assert.equal(queued.text,'queued');
  assert.equal(queued.turnId,'turn-one');
  assert.equal(calls.filter(c=>c.method === 'turn/steer').length,0);
  await host.queue(chat,queued.id,{kind:'remove',revision:queued.revision});
  await host.send(chat, 'two', 'two', [], undefined, 'steer');
  assert.deepEqual(calls.at(-1), {
    method: 'turn/steer',
    params: {
      threadId: 'native',
      clientUserMessageId: 'two',
      expectedTurnId: 'turn-one',
      input: [{ type: 'text', text: 'two' }],
    },
  });
  const stopping = host.stop(chat);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), {
    method: 'turn/interrupt',
    params: { threadId: 'native', turnId: 'turn-one' },
  });
  rpc.emit('notification', 'turn/completed', {
    threadId: 'native',
    turn: { id: 'turn-one', status: 'interrupted', items: [] },
  });
  await stopping;
});

test('Codex advertises model-specific speed and applies it to the intended native turn', async t => {
  const {host,chat,rpc,calls} = await fixture(t);
  const model = {provider:'codex',model:'alpha',reasoningEffort:'high'};
  const offered = (await host.models(chat)).groups[0].models[0].serviceTiers;
  assert.deepEqual(offered,[{id:'priority',name:'Fast',description:'1.5x speed, increased usage'}]);
  await assert.rejects(host.selectModel(chat,{...model,serviceTier:'ultrafast'}),{status:400});
  await host.selectModel(chat,{...model,serviceTier:'priority'});
  await host.selectModel(chat,model);
  assert.equal((await host.models(chat)).current.serviceTier,'priority');
  await host.send(chat,'fast','fast',[]);
  assert.deepEqual(calls.find(c=>c.method==='turn/start').params,{
    threadId:'native',clientUserMessageId:'fast',input:[{type:'text',text:'fast'}],model:'alpha',effort:'high',serviceTier:'priority',
  });
  await host.send(chat,'guide','guide',[],undefined,'steer');
  assert.ok(!Object.hasOwn(calls.find(c=>c.method==='turn/steer').params,'serviceTier'));
  await host.send(chat,'standard','normal',[],{...model,serviceTier:'default'});
  rpc.emit('notification','turn/completed',{threadId:'native',turn:{id:'turn-one',status:'completed',items:[]}});
  await new Promise(resolve=>setImmediate(resolve));
  const start = calls.findIndex(c=>c.method==='thread/queue/start');
  assert.deepEqual(calls[start-1],{method:'thread/settings/update',params:{threadId:'native',model:'alpha',effort:'high',serviceTier:'default'}});
});

test('Codex reset resolves project defaults, validates advertised choices and clears a speed override without sending', async t => {
  const {host,chat,root,calls} = await fixture(t,{model:'alpha',model_reasoning_effort:'high',service_tier:'unavailable'},{modelReasoningEffort:'low'});
  const {default:def} = await host.models(chat);
  assert.deepEqual(def,{provider:'codex',model:'alpha',reasoningEffort:'high',serviceTier:'default'});
  assert.equal(calls.find(c=>c.method==='config/read').params.cwd,root);
  assert.deepEqual((await host.models(undefined,root)).default,def);
  await assert.rejects(host.models(undefined,join(root,'unregistered')),{status:403});
  await host.selectModel(chat,{...def,reasoningEffort:'low',serviceTier:'priority'});
  await host.selectModel(chat,def);
  assert.deepEqual((await host.models(chat)).current,def);
  assert.ok(!calls.some(c=>c.method==='turn/start'));
});

test('clearing or sending the current edit leaves one empty composer and stale tabs cannot resurrect it', async () => {
  const db=tabDatabase(), key='queue-composer:test', box=outbox(db);
  const draft={id:'one',row:'row-one',text:'edited',previous:{text:'earlier input'}};
  db.device.set(key,draft);
  await changeQueueDraft(db,key,{expected:draft.id,release:[draft]});
  assert.equal(db.device.has(key),false);
  assert.deepEqual(db.device.get(key+'/cleanup'),[{id:'one',row:'row-one'}]);
  await changeQueueDraft(db,key,{expected:draft.id,next:draft});
  assert.equal(db.device.has(key),false);
  await assert.rejects(async()=>box.put({messageId:draft.id},{key,ref:draft}),/草稿/);
  const fresh={id:'two',row:'row-two',text:'fresh input'};
  await changeQueueDraft(db,key,{expected:null,next:fresh});
  await changeQueueDraft(db,key,{acknowledged:draft.id});
  assert.deepEqual(db.device.get(key),fresh);
  await box.put({messageId:fresh.id},{key,ref:fresh});
  assert.equal(db.device.has(key),false);
  assert.equal(db.device.has(key+'/cleanup'),false);
  assert.deepEqual([...db.rows.keys()],[fresh.id]);
});

test('Codex queue edits use the native row, steer once and deliver remaining items in order', async t => {
  const {host,chat,calls,rpc} = await fixture(t);
  await host.send(chat,'start','first',[]);
  for (const id of ['a','b','c']) await host.send(chat,id,id,[]);
  const [a,b,c] = (await host.history(chat)).queue;
  await host.queue(chat,b.id,{kind:'edit',revision:b.revision,content:[{type:'text',text:'new b'}]});
  await assert.rejects(host.queue(chat,b.id,{kind:'remove',revision:b.revision}),{status:409});
  const edited = (await host.history(chat)).queue[1];
  await assert.rejects(host.queue(chat,b.id,{kind:'steer',turnId:'different',revision:edited.revision}),{status:409});
  const race = await Promise.allSettled([1,2].map(()=>host.queue(chat,b.id,{kind:'steer',turnId:b.turnId,revision:edited.revision})));
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  const steers = calls.filter(c=>c.method==='turn/steer');
  assert.equal(steers.length,1);
  assert.equal(steers[0].params.clientUserMessageId,'b');
  assert.equal(steers[0].params.input[0].text,'new b');
  assert.deepEqual((await host.history(chat)).queue.map(q=>q.id),[a.id,c.id]);
  for (const turnId of ['turn-one','next-'+a.id]) {
    rpc.emit('notification','turn/completed',{threadId:'native',turn:{id:turnId,status:'completed',items:[]}});
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.deepEqual(calls.filter(c=>c.method==='thread/queue/start').map(c=>c.params.queuedSubmissionId),[a.id,c.id]);
});

test('Codex forwards native approvals once, declines unattended requests and cancels a resolved card', async (t) => {
  const { host, rpc, approvals, chat } = await fixture(t);
  await host.history(chat);
  const input = { threadId: 'native', turnId: 'turn-one', itemId: 'call', command: 'pwd' };
  function request(method, key, params = input) {
    const answers = [];
    rpc.emit('request', method, params, (result, error) => answers.push(error || result), key);
    return answers;
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const unknown = request('item/permissions/requestApproval', 1);
  assert.equal(unknown[0].code, -32601);
  const foreign = request('item/fileChange/requestApproval', 2, {
    ...input,
    threadId: 'another-desktop-thread',
  });
  assert.equal(foreign[0].code, -32601);
  const unattended = request('item/commandExecution/requestApproval', 3);
  await settle();
  assert.deepEqual(unattended, [{ decision: 'decline' }]);
  approvals.list(chat, 'phone');
  const allowed = request('item/commandExecution/requestApproval', 4);
  const card = approvals.list(chat)[0];
  assert.equal(card.reason, 'pwd');
  assert.throws(() => approvals.respond(card.id, 'allowed-once', 'wrong-chat'), { status: 409 });
  approvals.respond(card.id, 'allowed-once', chat);
  await settle();
  assert.deepEqual(allowed, [{ decision: 'accept' }]);
  assert.throws(() => approvals.respond(card.id, 'allowed-once', chat), { status: 409 });
  const cancelled = request('item/fileChange/requestApproval', 5);
  rpc.emit('notification', 'serverRequest/resolved', { requestId: 5 });
  await settle();
  assert.deepEqual(approvals.list(chat), []);
  assert.deepEqual(cancelled, []);
});

test('an ambiguous Codex send recovers its receipt from the native user item without submitting the turn again', async (t) => {
  const { host, chat, rpc, calls, interruptSend, setHistory } = await fixture(t);
  interruptSend();
  await assert.rejects(host.send(chat, 'one', 'id-one', []), /connection lost/);
  await assert.rejects(host.delivery(chat, 'id-one'), { status: 409 });
  await assert.rejects(host.send(chat, 'one', 'id-one', []), { status: 409 });
  rpc.emit('disconnect');
  setHistory([
    {
      id: 'turn-one',
      status: 'completed',
      items: [
        { id: 'u', type: 'userMessage', clientId: 'id-one', content: [{ type: 'text', text: 'one' }] },
        { id: 'a', type: 'agentMessage', text: 'ok' },
      ],
    },
  ]);
  assert.equal(await host.delivery(chat, 'id-one'), true);
  await host.send(chat, 'one', 'id-one', []);
  assert.deepEqual(
    (await host.history(chat)).messages.map((m) => m.text),
    ['one', 'ok']
  );
  assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1);
});

test('a slow mobile stream catches up with a snapshot and resumes from the next native delta', async (t) => {
  const { host, rpc, chat } = await fixture(t);
  const controller = new AbortController();
  const stream = host.events(chat, controller.signal);
  assert.equal((await stream.next()).value.type, 'snapshot');
  const delta = (text) =>
    rpc.emit('notification', 'item/agentMessage/delta', { threadId: 'native', delta: text });
  for (let i = 0; i < 200; i++) delta('a');
  assert.equal((await stream.next()).value.draft, 'a'.repeat(200));
  delta('b');
  assert.deepEqual((await stream.next()).value, { type: 'delta', text: 'b' });
  const end = stream.next();
  controller.abort();
  assert.equal((await end).done, true);
});

test('an external worktree belongs to its registered desktop project and a neighboring path does not', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'codex-projects-'));
  t.after(() => rm(tmp, {recursive:true, force:true}));
  const root = join(tmp, 'repo');
  const external = join(tmp, 'worktree');
  await mkdir(join(external, 'src'), {recursive:true});
  await writeFile(join(external,'.git'), 'gitdir: ' + join(root,'.git','worktrees','feature') + '\n');
  const project = {id:'project',roots:[{path:root}]};
  assert.equal(await projectFor({cwd:join(external,'src')},[project]),project);
  assert.equal(await projectFor({cwd:join(root,'lib')},[project]),project);
  assert.equal(await projectFor({cwd:root+'-unrelated'},[project]),undefined);
  const other = {id:'explicit',roots:[]};
  assert.equal(await projectFor({cwd:root,projectId:other.id},[project, other]),other);
  const shared = {id:'sibling', roots:[{path:join(tmp,'sibling')},{path:root}]};
  assert.equal(await projectFor({cwd:root},[shared,project]), project);
  assert.equal(await projectFor({cwd:root},[project,{...project,id:'duplicate'}]), undefined);
});

test('Codex sidebar uses desktop membership across shared roots, renamed projects and mobile aliases', async t => {
  const home = await mkdtemp(join(tmpdir(),'codex-sidebar-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const first = {id:'legacy',name:'sample-app-legacy',roots:[{path:home}]};
  const second = {id:'main',name:'sample-app',roots:[{path:home}],metadata:{'codex.localProjectId':'legacy-main'}};
  const thread = randomUUID(), mobile = randomUUID(), none = randomUUID(), hidden = randomUUID();
  const alias = 'session-' + randomUUID();
  const projectId = id => 'session-codex-' + id;
  const stored = {
    'thread-project-assignments':{
      [thread]:{projectKind:'local',projectId:'legacy-main'},
      [mobile]:{projectKind:'local',projectId:'legacy-main'},
      [hidden]:{projectKind:'local',projectId:'legacy-main'},
    },
    'projectless-thread-ids':[none],
  };
  await writeFile(join(home,'.codex-global-state.json'),JSON.stringify(stored));
  await writeFile(join(home,'codex-threads.json'),JSON.stringify({
    [alias]:{threadId:mobile,projectId:first.id,cwd:home,sent:true},
  }));
  const rpc = new EventEmitter();
  rpc.call = async (method,params) => {
    if (method === 'project/list') return {data:[first,second]};
    assert.equal(method,'thread/list');
    assert.equal(params.currentAccountOnly,true);
    return {data:params.archived ? [] : [thread,mobile,none].map(id=>({
      id, name:'旧聊天', cwd:home, source:'vscode', projectId:first.id, updatedAt:2,
    }))};
  };
  const host = codexHost({rpc,root:home,codexHome:home,workspaces:[home],sandbox:'read-only',showDesktopHistory:true});
  t.after(() => host.close());
  const groups = async () => new Map((await host.workspaces()).items.map(g=>[g.id,g.sessionIds]));
  let items = await groups();
  assert.deepEqual(items.get(first.id),[]);
  assert.deepEqual(new Set(items.get(second.id)),new Set([projectId(thread),alias]));
  assert.deepEqual(new Set(items.get('codex-recent')),new Set([projectId(thread),alias,projectId(none)]));

  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(join(home,'.codex-global-state.sqlite'));
  try {
    db.exec('CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key))');
    const put = db.prepare('INSERT INTO settings VALUES(?,?,?)');
    put.run('global','thread-project-assignments',JSON.stringify({[thread]:{projectKind:'remote',projectId:second.id}}));
    put.run('global','projectless-thread-ids',JSON.stringify([none]));
    put.run('another-scope','thread-project-assignments',JSON.stringify(stored['thread-project-assignments']));
    items = await groups();
    assert.deepEqual(items.get(first.id),[alias]);
    assert.deepEqual(items.get(second.id),[]);
    assert.ok(items.get('codex-recent').includes(projectId(thread)));
  } finally { db.close(); }
});

test('reading desktop history and projects respects account scope and never takes the writer lock', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rpc = new EventEmitter();
  const native = randomUUID(), alias = 'session-codex-' + native, mobileNative = randomUUID();
  const record = { id: native, source: 'vscode', name: '桌面历史', cwd: '/desktop/project', updatedAt: 2 };
  const archive = { ...record, id: randomUUID(), name: null, preview: '已归档的正文' };
  const calls = [];
  let visible = true;
  rpc.call = async (method, params) => {
    calls.push(method);
    if (method === 'thread/start') return { thread: { id: mobileNative, turns: [] } };
    if (method === 'project/list' || method === 'thread/queue/list') return {data:[]};
    if (method === 'thread/list') {
      assert.equal(params.currentAccountOnly, true);
      assert.deepEqual(params.modelProviders, []);
      const records = params.archived ? [archive] : params.cursor ? [record, { ...record, id: mobileNative }] :
        [record, { ...record, id: randomUUID(), parentThreadId: native }, { ...record, id: randomUUID(), ephemeral: true }];
      return { data: visible ? records : [], nextCursor: visible && !params.archived && !params.cursor ? 'next' : null };
    }
    if (method === 'thread/timeline/list') throw Object.assign(new Error('method not found'), {rpcCode:-32601});
    if (method === 'thread/turns/list') {
      assert.equal(params.threadId, native);
      assert.equal(params.itemsView, 'full');
      assert.equal(params.sortDirection, 'asc');
      const user = { type: 'userMessage', id: 'u', content: [{ type: 'text', text: '问题' }] };
      const answer = { type: 'agentMessage', id: 'a', text: '回复' };
      const id = params.cursor ? 'two' : 'one';
      return { data: [{ id, items: [user, answer] }], nextCursor: params.cursor ? null : 'next' };
    }
    throw new Error('unexpected call: ' + method);
  };
  const host = codexHost({ rpc, root, workspaces: [root], sandbox: 'read-only', showDesktopHistory: true });
  t.after(() => host.close());
  const mobile = await host.create(root);
  await host.history(mobile);
  const list = await host.list();
  assert.equal(list.length, 3);
  assert.equal(list.find((row) => row.id === alias).title, '桌面历史');
  assert.equal(list.find((row) => row.archived).title, '已归档的正文');
  const workspaces = await host.workspaces();
  assert.deepEqual(workspaces.roots, [root]);
  assert.ok(workspaces.items.find((w) => w.readOnly).sessionIds.includes(alias));
  await assert.rejects(host.create(record.cwd), { status: 403 });
  const page = await host.history(alias, { limit: 1 });
  assert.deepEqual(page.messages.map((m) => [m.seq, m.text]), [[3, '回复']]);
  assert.deepEqual((await host.history(alias, { beforeSeq: page.beforeSeq, throughSeq: page.cursor, limit: 2 }))
    .messages.map((m) => m.seq), [1, 2]);
  const stop = new AbortController();
  const stream = host.events(alias, stop.signal);
  assert.equal((await stream.next()).value.messages.length, 4);
  stop.abort();
  assert.equal((await stream.next()).done, true);
  await assert.rejects(host.send('session-codex-' + archive.id, 'test', randomUUID(), []), { status: 409 });
  await assert.rejects(host.history('session-codex-' + randomUUID()), { status: 404 });
  visible = false;
  await assert.rejects(host.history(alias), { status: 404 });
  await assert.rejects(host.send(alias,'test',randomUUID(),[]), {status:404});
  assert.ok(!calls.includes('thread/resume') && !calls.includes('turn/start'));
});

test('mobile turns stream public summaries, commentary and tool state and coalesce native replay', async (t) => {
  const {host,chat,rpc} = await fixture(t);
  const controller = new AbortController();
  const stream = host.events(chat, controller.signal);
  await stream.next();
  const event = (method,params) => rpc.emit('notification',method,{threadId:'native',turnId:'first',...params});
  const step = {id:'tool',type:'mcpToolCall',tool:'list_projects',status:'inProgress',
    arguments:{secret:'PRIVATE_TOOL_INPUT'},result:{value:'PRIVATE_TOOL_RESULT'}};
  event('turn/started',{turn:{id:'first',startedAt:1000}});
  event('item/reasoning/textDelta',{itemId:'r',delta:'PRIVATE_REASONING'});
  event('item/reasoning/summaryTextDelta',{itemId:'r',summaryIndex:0,delta:'核对项目'});
  event('item/reasoning/summaryTextDelta',{itemId:'r',summaryIndex:1,delta:'检查分组'});
  const summary = {id:'r',type:'reasoning',summary:['核对项目','检查分组'],content:['PRIVATE_REASONING']};
  const progress = {id:'comment',type:'agentMessage',phase:'commentary',text:'正在列出项目。'};
  event('item/completed',{item:summary});
  event('item/completed',{item:progress});
  event('item/started',{item:step});
  const complete = {...step,status:'completed'};
  event('item/completed',{item:complete});
  const answer = {id:'final',type:'agentMessage',text:'已完成。'};
  event('turn/completed',{turn:{id:'first',status:'completed',startedAt:1000,completedAt:1009,durationMs:9025,items:[summary,progress,complete,answer]}});
  const frames = [];
  for await (const frame of stream) {
    frames.push(frame);
    if (frame.type === 'working' && !frame.busy) break;
  }
  controller.abort();
  assert.equal(frames.filter(f=>f.type==='thinking').map(f=>f.text).join(''),'核对项目\n\n检查分组');
  assert.ok(frames.some(f=>f.role==='tool' && f.name==='列出项目' && f.phase==='start'));
  const {messages,turnActivity} = await host.history(chat);
  assert.deepEqual(turnActivity,[{id:'first',status:'completed',startedAt:1000000,completedAt:1009000,durationMs:9025}]);
  assert.deepEqual(frames.at(-1).turnActivity,turnActivity);
  assert.deepEqual(messages.map(r=>[r.role,r.phase]),[['thinking',undefined],['assistant','commentary'],['tool','end'],['assistant',undefined]]);
  assert.doesNotMatch(JSON.stringify([frames,messages]),/PRIVATE_/);
  event('turn/completed',{turn:{id:'second',status:'completed',items:[{...answer,text:'另一次回复'}]}});
  assert.equal((await host.history(chat)).messages.at(-1).text,'另一次回复');
});

test('desktop activity refreshes before the final even when metadata is unchanged and older cursors are sparse', async (t) => {
  const root = await mkdtemp(join(tmpdir(),'codex-timeline-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const native = randomUUID(), id = 'session-codex-' + native, rpc = new EventEmitter();
  const nativeRow = (position,item) => ({type:'item',turnId:'t',position,item});
  const timeline = [nativeRow(12,{type:'userMessage',id:'u',content:[{type:'text',text:'提问'}]})];
  rpc.call = async (method,p) => {
    if (method === 'thread/list') return {data:[{id:native,source:'vscode',name:'测试',updatedAt:1,createdAt:1,historyMode:'paginated',status:{type:'notLoaded'}}]};
    if (method === 'thread/queue/list') return {data:[]};
    assert.equal(method,'thread/timeline/list');
    const end = Number(p.cursor ?? timeline.length), start = Math.max(0,end-2);
    return {data:timeline.slice(start,end),nextCursor:start ? String(start) : null};
  };
  const host = codexHost({rpc,root,workspaces:[root],showDesktopHistory:true});
  t.after(()=>host.close());
  const stop = new AbortController(), stream = host.events(id,stop.signal);
  try {
    assert.deepEqual((await stream.next()).value.messages.map(m=>m.seq),[12]);
    timeline.push(nativeRow(21,{id:'raw',type:'reasoning',summary:[],content:['PRIVATE_REASONING']}),
      nativeRow(38,{id:'s',type:'mcpToolCall',tool:'list_projects',status:'inProgress'}));
    const step = (await stream.next()).value;
    assert.deepEqual([step.type,step.role,step.phase],['message','tool','start']);
    timeline.at(-1).item.status = 'completed';
    timeline.push(nativeRow(51,{id:'a',type:'agentMessage',phase:'final_answer',text:'回复'}),
      {position:59,type:'turnCompleted',turnId:'t',status:'completed',startedAt:10,completedAt:41,durationMs:31400});
    const fresh = (await stream.next()).value;
    assert.deepEqual(fresh.messages.map(m=>[m.seq,m.phase]),[[12,undefined],[38,'end'],[51,undefined]]);
    assert.equal(fresh.busy,false);
    assert.deepEqual(fresh.turnActivity,[{id:'t',status:'completed',startedAt:10000,completedAt:41000,durationMs:31400}]);
    const page = await host.history(id,{limit:1});
    const older = await host.history(id,{beforeSeq:page.beforeSeq,throughSeq:page.cursor,limit:1});
    assert.deepEqual([page.messages[0].seq,older.messages[0].seq],[51,38]);
    const first = await host.history(id,{beforeSeq:older.beforeSeq,throughSeq:page.cursor,limit:1});
    assert.equal(first.hasMore,false);
    assert.equal(first.messages[0].seq,12);
    assert.doesNotMatch(JSON.stringify(fresh),/PRIVATE_/);
  } finally { stop.abort(); await stream.return(); }
});
