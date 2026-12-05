import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { MobileClient } from '../public/client.js';
import { findCodex } from '../lib/codex/desktop.js';
import { localModel } from './local-model.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-mobile-e2e-')));
const home = join(root, 'profile'),
  data = join(root, 'gateway'),
  cwd = join(root, 'project');
await Promise.all([mkdir(home), mkdir(cwd)]);
const binary = await findCodex();
const windowsTransport=process.platform==='win32' || process.argv.includes('--windows-transport');
const env = { ...process.env, CODEX_HOME: home, DSH_HOME: join(root, 'unused-harness') };
const deadline = AbortSignal.timeout(process.argv.includes('--switch') ? 240000 : 180000);
let calls = 0;
let askOnNextTurn = false, sawAnswer = false;
let requestPermission, permissionFeedback;
const speedRequests = new Map();
const continuedModels = new Map();
const modelAnswers = new Map();
let desktopActivity, partialReply, proposedPlan, reviewOutput, sharedStarted = false;
const model = http.createServer(async (req, res) => {
  if (req.url.endsWith('/responses/compact')) {
    for await (const _ of req) { /* consume input first */ }
    return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
      id:'fixture-compact', object:'response.compaction', created_at:1,
      output:[{type:'compaction',encrypted_content:'fixture-summary'}],
    }));
  }
  if (!req.url.endsWith('/responses')) return res.writeHead(404).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  const prompt = payload.input.findLast(i=>i.role==='user')?.content;
  for (const marker of ['桌面在切换模型后继续','网页在切换模型后继续']) {
    if (JSON.stringify(prompt || '').includes(marker)) continuedModels.set(marker,payload.model);
  }
  for (const marker of ['标准速度回环','从手机停止本轮']) {
    if (JSON.stringify(prompt || '').includes(marker)) speedRequests.set(marker,payload.service_tier ?? 'default');
  }
  if (payload.input.some(item => item.type === 'function_call_output' &&
      JSON.stringify(item.output).includes('手机选乙'))) sawAnswer = true;
  for (const item of payload.input.filter(i=>i.type==='function_call_output' && i.call_id?.startsWith('call_fixture_'))) {
    const parsed = JSON.parse(typeof item.output === 'string' ? item.output : item.output[0].text);
    modelAnswers.set(item.call_id,parsed.answers.choice.answers);
  }
  for (const item of payload.input.filter(i=>i.type==='function_call_output' && i.call_id?.startsWith('call_perm_')))
    permissionFeedback = typeof item.output === 'string' ? item.output : JSON.stringify(item.output);
  calls++;
  const id = 'resp_' + calls,
    item = { id: 'msg_' + calls, type: 'message', role: 'assistant', content: [] };
  const parts = reviewOutput ? [reviewOutput] : proposedPlan ? ['<proposed_plan>\n', proposedPlan, '\n</proposed_plan>'] : ['海风', '收到'];
  proposedPlan = undefined;
  const output = parts.join('');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (type, data) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  emit('response.created', { response: { id, status: 'in_progress', output: [] } });
  if (desktopActivity?.stage === 'start') {
    desktopActivity.stage = 'tool';
    const name = 'exec_command';
    const group = payload.tools.find(t => t.tools?.some(f => f.name === name));
    assert.ok(group || payload.tools.some(t => t.name === name));
    const items = [
      {type:'reasoning',id:'rs_' + calls,summary:[{type:'summary_text',text:'核对测试目录'}]},
      {...item,phase:'commentary',status:'completed',content:[{type:'output_text',text:'正在核对测试目录。',annotations:[]}]},
      {type:'function_call',id:'fc_' + calls,call_id:'call_pwd_' + calls,name,
        ...(group ? {namespace:group.name} : {}),arguments:JSON.stringify({cmd:desktopActivity.cmd || 'pwd',yield_time_ms:desktopActivity.yieldMs ?? 10000}),status:'completed'},
    ];
    for (const [output_index,entry] of items.entries()) {
      emit('response.output_item.added',{output_index,item:{...entry,status:'in_progress'}});
      emit('response.output_item.done',{output_index,item:entry});
    }
    emit('response.completed',{response:{id,status:'completed',output:items}});
    res.end();
    return;
  }
  if (desktopActivity?.stage === 'tool') {
    desktopActivity.stage = 'final';
    desktopActivity.ready.resolve();
    await desktopActivity.release.promise;
  }
  if (askOnNextTurn) {
    const name = 'request_user_input';
    askOnNextTurn = false;
    const group = payload.tools.find(t => t.tools?.some(f => f.name === name));
    assert.ok(group || payload.tools.some(t => t.name === name), 'the native tool must be offered');
    const q = {id:'choice',header:'验收',question:'请选择验收选项',
      options:['手机选甲','手机选乙'].map(label => ({label,description:label}))};
    const call = {type:'function_call',id:'fc_' + calls,call_id:'call_fixture_' + calls,name,
      ...(group ? {namespace:group.name} : {}), arguments:JSON.stringify({questions:[q]}),status:'completed'};
    emit('response.output_item.added',{output_index:0,item:{...call,arguments:'',status:'in_progress'}});
    emit('response.output_item.done',{output_index:0,item:call});
    emit('response.completed',{response:{id,status:'completed',output:[call]}});
    res.end();
    return;
  }
  if (requestPermission && Array.isArray(payload.tools) && payload.tools.length) {
    const name = 'request_permissions';
    const group = payload.tools.find(t => t.tools?.some(f => f.name === name));
    assert.ok(group || payload.tools.some(t => t.name === name),'fixture needs native permission requests');
    const call = {type:'function_call',id:'fc_perm_' + calls,call_id:'call_perm_'+calls,name,
      ...(group ? {namespace:group.name} : {}), arguments:JSON.stringify(requestPermission),status:'completed'};
    requestPermission = undefined;
    emit('response.output_item.added',{output_index:0,item:{...call,arguments:'',status:'in_progress'}});
    emit('response.output_item.done',{output_index:0,item:call});
    emit('response.completed',{response:{id,status:'completed',output:[call]}});
    res.end();
    return;
  }
  emit('response.output_item.added', { output_index: 0, item });
  if (partialReply) await delay(700);
  for (const delta of parts) {
    await delay(300);
    emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta });
    if (delta === '海风' && partialReply) await partialReply.promise;
  }
  const done = {
    ...item,
    status: 'completed',
    content: [{ type: 'output_text', text: output, annotations: [] }],
  };
  emit('response.output_item.done', { output_index: 0, item: done });
  emit('response.completed', {
    response: {
      id,
      status: 'completed',
      output: [done],
      usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
    },
  });
  res.end();
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');
const probe = net.createServer();
probe.listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = probe.address().port;
await new Promise((r) => probe.close(r));
const base = 'http://127.0.0.1:' + port;
const skillRoot=join(home,'skills','mobile-fixture');
await mkdir(skillRoot,{recursive:true});
await writeFile(join(skillRoot,'SKILL.md'),'---\nname: mobile-fixture\ndescription: Verify native mobile skill selection.\n---\nReturn the requested fixture response.\n');
await writeFile(
  join(home, 'config.toml'),
  `model="gpt-5.4"
model_provider="fixture"
[model_providers.fixture]
name="Loopback"
base_url="http://127.0.0.1:${model.address().port}/v1"
wire_api="responses"
requires_openai_auth=false
[features]
default_mode_request_user_input=true
request_permissions_tool=true
`
);
if(process.argv.includes('--mcp-form')) {
  const config=join(home,'config.toml'),fixture=fileURLToPath(new URL('./fixtures/codex-form.mjs',import.meta.url));
  const mcp='\n[mcp_servers.mobile_form]\ncommand='+JSON.stringify(process.execPath)+'\nargs=['+JSON.stringify(fixture)+']\n';
  await writeFile(config,(await readFile(config,'utf8'))+mcp);
}
const children = new Set();
function desktop() {
  const child = spawn(binary, ['app-server', '--listen', 'stdio://'], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  children.add(child);
  const waits = new Map();
  const events = new EventEmitter();
  let next = 0;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const r = JSON.parse(line);
    if (r.id !== undefined && !r.method) waits.get(r.id)?.(r);
    if (r.method === 'turn/completed') events.emit('completed', r.params);
  });
  const write = (o) => child.stdin.write(JSON.stringify(o) + '\n');
  return {
    events,
    async rpc(method, params) {
      const id = ++next;
      const p = new Promise((resolve, reject) => {
        waits.set(id, (r) => {
          waits.delete(id);
          r.error ? reject(new Error(r.error.message)) : resolve(r.result);
        });
      });
      write({ id, method, params });
      return p;
    },
    write,
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 1500);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
async function online(want = true, signal = deadline) {
  for (let i = 0; i < 150; i++) {
    const info = await fetch(base + '/api/m/v1/info', { signal: AbortSignal.timeout(300) })
      .then((r) => r.json())
      .catch(() => null);
    if (!!info?.epoch === want) return info;
    await delay(100, undefined, { signal });
  }
  throw new Error(want ? 'Codex 网关未启动' : '最后一个桌面连接退出后网关仍在运行');
}
const install = () =>
  promisify(execFile)(
    process.execPath,
    [
      join(process.env.CODEX_TEST_INSTALL_DIR || '.', 'scripts', 'install-codex.js'),
      '--data',
      data,
      '--workspace',
      cwd,
      '--codex',
      binary,
      '--port',
      String(port),
      '--local-only',
      '--history',
      'desktop',
    ],
    { env, timeout: 15000 }
  );
async function startSession() {
  const client = desktop();
  await client.rpc('initialize', { clientInfo: { name: 'test_plugin_session', version: '1' } });
  client.write({ method: 'initialized' });
  await client.rpc('thread/start', { cwd, approvalPolicy: 'on-request', sandbox: 'read-only' });
  return client;
}

// Run the real desktop plugin with its own profile. Only Harness is opened.
async function startHarness(expectCodex = true) {
  const harnessRoot = join(root, 'harness'), harnessHome = join(harnessRoot, 'home');
  const profile = join(harnessHome, 'profiles', 'harness-mobile-test');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    private: true, name: 'isolated-harness',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }));
  const repo = process.env.DSH_TEST_PLUGIN_DIR || fileURLToPath(new URL('..', import.meta.url));
  const patch = join(harnessRoot, 'gateway.patch.yml');
  await writeFile(patch, JSON.stringify([{ insert: [{ id: 'mobile', name: join(repo, 'lib', 'plugin.js') }] }]));
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const harnessPort = listener.address().port;
  await new Promise(done => listener.close(done));
  const fixture = await localModel();
  const cli = process.env.REPLICA_DSH_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
  const child = spawn(cli, ['--profile', 'harness-mobile-test', '--patch', patch, '--no-open', '--host', '127.0.0.1', '--port', String(harnessPort)], {
    cwd, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...env, DSH_HOME: harnessHome, REPLICA_DATA: harnessRoot, DSH_PROFILE: 'desktop', DSH_CODEX_MOBILE_DATA: data,
      REPLICA_DISCOVERY: 'off', DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'fixture-only', DEEPSEEK_BASE_URL: fixture.url },
  });
  children.add(child);
  const exited = once(child, 'close').finally(() => {
    fixture.server.closeAllConnections();
    fixture.server.close();
  });
  // An unavailable CLI should fail the fixture without leaving its model server open.
  exited.catch(() => {});
  const close = async () => { child.kill(); await exited; };
  try {
    const hostUrl = 'http://127.0.0.1:' + harnessPort;
    let info;
    for (let i = 0; i < 100 && !info?.hostId; i++) {
      if (child.exitCode !== null) throw new Error('隔离 Harness 启动失败');
      info = await fetch(hostUrl + '/api/m/v1/info', {signal:AbortSignal.timeout(500)}).then(r => r.json()).catch(() => null);
      if (!info?.hostId) await delay(100, undefined, {signal:deadline});
    }
    assert.ok(info?.hostId);
    if (expectCodex) assert.notEqual(info.hostId, (await online()).hostId);
    const ticket = await fetch(hostUrl + '/m/panel/pair', { method:'POST', headers:{'content-type':'application/json'}, body:'{}' }).then(r => r.json());
    const phone = new MobileClient(hostUrl);
    await phone.pair(ticket.code);
    const chat = await phone.call('create');
    const stream = phone.events(chat.id, deadline);
    assert.equal((await stream.next()).value.type, 'snapshot');
    await phone.send(chat.id, '只开 Harness 的 DeepSeek 会话', crypto.randomUUID());
    let text = '';
    for await (const frame of stream) {
      if (frame.type === 'delta') text += frame.text;
      if (frame.type === 'working' && !frame.busy) break;
    }
    assert.equal(text, '本地联调已收到消息。');
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function checkDesktopHistory(phone, checkView) {
  const otherCwd = join(root, 'desktop-project');
  await mkdir(otherCwd);
  const source = desktop();
  try {
    await source.rpc('initialize', { clientInfo: { name: 'codex_desktop', version: '1' }, capabilities:{experimentalApi:true} });
    source.write({ method: 'initialized' });
    const { project } = await source.rpc('project/create', {name:'桌面测试项目',roots:[{path:otherCwd}],idempotencyKey:crypto.randomUUID()});
    const { thread } = await source.rpc('thread/start', {projectId:project.id, historyMode:'paginated', cwd: otherCwd, approvalPolicy: 'on-request', sandbox: 'read-only' });
    desktopActivity = {stage:'start',ready:Promise.withResolvers(),release:Promise.withResolvers()};
    const completed = once(source.events, 'completed', { signal: deadline });
    const name = 'codex-clipboard-' + crypto.randomUUID() + '.png', clipboard = join(root, name);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGPQDusGIgAGmwIZ4E7g0wAAAABJRU5ErkJggg==';
    await writeFile(clipboard, Buffer.from(png,'base64'));
    const caption = '# Files mentioned by the user:\n\n## ' + name + ': ' + clipboard + '\nImage attachment: true\n\n## My request:\n桌面历史测试';
    await source.rpc('turn/start', { threadId: thread.id, input: [{type:'text',text:caption},{type:'localImage',path:clipboard}] });
    const id = 'session-codex-' + thread.id;
    await Promise.race([desktopActivity.ready.promise, completed.then(() => assert.fail('turn ended before the desktop activity fixture'))]);
    const stop = new AbortController();
    const stream = phone.events(id, AbortSignal.any([deadline,stop.signal]));
    try {
      const visible = [];
      let sawActivity = false;
      for await (const frame of stream) {
        if (frame.type === 'snapshot') visible.splice(0,visible.length,...frame.messages);
        if (frame.type === 'message') visible.push(frame);
        assert.ok(!visible.some(row => row.text === '海风收到'));
        if (visible.some(row => row.phase === 'commentary' && row.text === '正在核对测试目录。') &&
            visible.some(row => row.role === 'thinking' && row.text === '核对测试目录') &&
            visible.some(row => row.role === 'tool' && row.name === '运行命令' && row.phase === 'end')) {
          sawActivity = true;
          break;
        }
      }
      assert.ok(sawActivity, 'phone must receive summary, progress and tool completion before final is released');
    } finally {
      stop.abort();
      desktopActivity.release.resolve();
    }
    const [event] = await completed;
    assert.equal(event.threadId, thread.id);
    assert.equal(event.turn.status, 'completed');
    await rm(clipboard);
    const imageRow = (await phone.messages(id)).messages.find(m => m.text === '桌面历史测试');
    assert.deepEqual(imageRow.images,[{index:1}]);
    const image = await phone.call('codex/image',{session:id,turnId:imageRow.turnId,itemId:imageRow.itemId,index:1});
    assert.equal(image.mediaType,'image/png');
    assert.deepEqual(Buffer.from(image.data,'base64'),Buffer.from(png,'base64'));
    const chat = (await phone.call('sessions')).chats.find((item) => item.id === id);
    assert.ok(chat?.desktopChat && !chat.readOnly);
    assert.equal(chat.cwd, otherCwd);
    const workspaces = await phone.workspaces();
    assert.deepEqual(new Set(workspaces.roots), new Set([cwd,otherCwd]));
    assert.ok(workspaces.items.some((w) => w.id === project.id && w.sessionIds.includes(id)));
    assert.ok(workspaces.items.some((w) => w.name === '最近' && w.sessionIds.includes(id)));
    // Reproduce a desktop sidebar move while the chat keeps its original cwd.
    const legacyId = crypto.randomUUID(), targetPath = join(root, 'second-desktop-project');
    await mkdir(targetPath);
    const {project:target} = await source.rpc('project/create', {
      name:'另一个桌面项目',roots:[{path:targetPath}],metadata:{'codex.localProjectId':legacyId},
      idempotencyKey:crypto.randomUUID(),
    });
    const preferences = join(home,'.codex-global-state.json');
    await writeFile(preferences,JSON.stringify({'thread-project-assignments':{[thread.id]:{projectKind:'local',projectId:legacyId}}}));
    const moved = (await phone.workspaces()).items;
    assert.ok(moved.find(w => w.id === target.id).sessionIds.includes(id));
    assert.ok(!moved.find(w => w.id === project.id).sessionIds.includes(id));
    assert.ok(moved.find(w => w.recent).sessionIds.includes(id));
    await rm(preferences);
    const last = await phone.messages(id, { limit: 1 });
    assert.equal(last.messages[0].text, '海风收到');
    const older = await phone.messages(id, { beforeSeq: last.beforeSeq, throughSeq: last.cursor, limit: 1 });
    assert.ok(older.messages.length);
    assert.deepEqual((await phone.questions(id)).items,[]);
    await assert.rejects(phone.answer(id,'async/call_old',[{id:'old',selected:[]}]),{status:409});
    assert.deepEqual((await source.rpc('thread/queue/list',{threadId:thread.id})).data,[]);
    const mid = crypto.randomUUID();
    await Promise.all([phone.send(id,'手机接着聊',mid), phone.send(id,'手机接着聊',mid)]);
    const queued = await source.rpc('thread/queue/list',{threadId:thread.id});
    assert.equal(queued.data.filter(r => r.clientUserMessageId === mid).length,1);
    await source.rpc('thread/unsubscribe',{threadId:thread.id});
    for (;;) {
      const history = await phone.messages(id);
      if (history.messages.some(r=>r.text==='手机接着聊') && history.messages.at(-1).role === 'assistant') break;
      await delay(200, undefined, {signal:deadline});
    }
    await source.close();
    askOnNextTurn = true;
    await phone.send(id,'请让我选择',crypto.randomUUID());
    let prompt;
    while (!(prompt = (await phone.questions(id)).items[0])) await delay(200, undefined, { signal:deadline });
    const question = prompt.questions[0];
    assert.deepEqual(question.options.map(o=>o.label),['手机选甲','手机选乙']);
    if (checkView) await checkView(id);
    else await phone.answer(id,prompt.id,[{id:question.id,selected:['手机选乙']}]);
    assert.deepEqual((await phone.questions(id)).items,[]);
    for (;;) {
      const history = await phone.messages(id);
      if (sawAnswer && history.messages.some(r=>r.text==='手机接着聊') && history.messages.at(-1).role === 'assistant') {
        assert.equal(history.messages.filter(r=>r.text==='手机接着聊').length,1);
        break;
      }
      await delay(300, undefined, {signal:deadline});
    }
    assert.equal((await phone.delivery(id,mid)).state,'accepted');
    assert.equal((await phone.call('sessions')).chats.find(c=>c.id===id)?.title,chat.title);
    const archiveClient = desktop();
    try {
      await archiveClient.rpc('initialize',{clientInfo:{name:'codex_desktop',version:'1'}});
      archiveClient.write({method:'initialized'});
      for (;;) {
        try { await archiveClient.rpc('thread/archive', {threadId:thread.id}); break; }
        catch (e) { if (!/active writer/.test(e.message)) throw e; }
        await delay(250, undefined, {signal:deadline});
      }
    } finally { await archiveClient.close(); }
    const archived = (await phone.call('sessions')).chats.find((item) => item.id === id);
    assert.equal(archived?.archived, true);
    await assert.rejects(phone.send(id, '归档保护', crypto.randomUUID()), {status:409});
    await phone.archive(id, false);
    await phone.rename(id, '从手机改名的桌面会话');
    await phone.pin(id);
    const changed = (await phone.call('sessions')).chats.find(c => c.id === id);
    assert.equal(changed.title, '从手机改名的桌面会话');
    assert.equal(changed.archived, false);
    assert.equal(changed.pinned, true);
    await phone.pin(id, false);
    await phone.archive(id);
    assert.equal((await phone.call('sessions')).chats.find(c => c.id === id).archived, true);
  } finally { desktopActivity?.release.resolve(); desktopActivity = null; await source.close(); }
  await checkDetachedModel(phone,otherCwd);
}

async function checkDetachedModel(phone, directory) {
  async function openDesktop() {
    const client = desktop();
    await client.rpc('initialize',{clientInfo:{name:'codex_desktop',version:'1'},capabilities:{experimentalApi:true}});
    client.write({method:'initialized'});
    return client;
  }
  let source = await openDesktop();
  try {
    const {thread} = await source.rpc('thread/start',{cwd:directory,historyMode:'paginated',sandbox:'read-only'});
    const id = 'session-codex-'+thread.id;
    const first = once(source.events,'completed',{signal:deadline});
    await source.rpc('turn/start',{threadId:thread.id,input:[{type:'text',text:'建立切换模型测试会话'}]});
    assert.equal((await first)[0].turn.status,'completed');
    const catalog = await phone.models(id);
    const choices = catalog.groups[0].models;
    const targetModel = choices.find(m=>m.id==='gpt-6.2-sol') || choices.find(m=>m.id!==catalog.current.model);
    assert.ok(targetModel);
    const effort = targetModel.reasoning.efforts.find(e=>e.id==='max') || targetModel.reasoning.efforts.at(-1);
    const setting = {provider:'codex',model:targetModel.id,reasoningEffort:effort.id,serviceTier:'default'};
    await assert.rejects(phone.selectModel(id,setting),{status:409});
    await source.close();
    await phone.selectModel(id,setting);
    source = await openDesktop();
    // The picker has returned. The original thread must already be free for an
    // independent desktop process, even while the workbench stays open.
    const reopened = await source.rpc('thread/resume',{threadId:thread.id,excludeTurns:true});
    assert.equal(reopened.thread.id,thread.id);
    assert.equal(reopened.model,setting.model);
    assert.equal(reopened.reasoningEffort,setting.reasoningEffort);
    assert.equal(reopened.serviceTier,setting.serviceTier);
    assert.equal((await phone.models(id)).current.model,setting.model);
    assert.equal((await source.rpc('thread/turns/list',{threadId:thread.id,limit:5,itemsView:'summary'})).data.length,1);
    const continued = once(source.events,'completed',{signal:deadline});
    await source.rpc('turn/start',{threadId:thread.id,input:[{type:'text',text:'桌面在切换模型后继续'}]});
    assert.equal((await continued)[0].turn.status,'completed');
    assert.equal(continuedModels.get('桌面在切换模型后继续'),setting.model);
    await source.close();
    const mid = crypto.randomUUID();
    await phone.send(id,'网页在切换模型后继续',mid);
    for (;;) {
      const history = await phone.messages(id);
      if (!history.busy && history.messages.at(-1)?.role==='assistant' && history.messages.some(row=>row.text==='网页在切换模型后继续')) break;
      await delay(100,undefined,{signal:deadline});
    }
    assert.equal(continuedModels.get('网页在切换模型后继续'),setting.model);
    source = await openDesktop();
    const back = await source.rpc('thread/resume',{threadId:thread.id,excludeTurns:true});
    assert.equal(back.thread.id,thread.id);
    assert.equal(back.model,setting.model);
    console.log('Desktop and phone continued the original thread on the selected model, with immediate desktop reopen after the picker and after the phone turn.');
  } finally { await source.close(); }
}

async function checkSharedDesktop(phone, browserCheck) {
  const { CodexRpc } = await import('../lib/codex/rpc.js');
  const { controlSocket } = await import('../lib/codex/desktop-live.js');
  let endpoint=controlSocket(home);
  if(windowsTransport) {
    const {desktopEndpoint}=await import('../lib/codex/windows-bridge.js');
    endpoint={url:desktopEndpoint(JSON.parse(await readFile(join(data,'gateway.json'),'utf8')))};
  } else {
    await promisify(execFile)(binary,['app-server','daemon','start'],{env,timeout:20000});
    sharedStarted = true;
  }
  const source = new CodexRpc(null,null,null,endpoint);
  const received = [], notices = [], permissions = [], forms=[];
  source.on('request',(method,p,answer,key) => {
    if (method === 'item/tool/requestUserInput') received.push({p,answer,key});
    if(method==='mcpServer/elicitation/request') forms.push({p,answer,key});
    if (method === 'item/permissions/requestApproval') permissions.push({p,answer,key});
  });
  source.on('notification',(method,params) => notices.push({method,params}));
  async function until(read) {
    for (let attempt=0; attempt<100; attempt++) {
      const value = await read();
      if (value) return value;
      await delay(100,undefined,{signal:deadline});
    }
    throw Error('共享桌面状态等待超时');
  }
  async function checkPermissions() {
    const {thread} = await source.call('thread/start',{
      cwd, historyMode:'paginated', approvalPolicy:'on-request', sandbox:'read-only',
    });
    const id = 'session-codex-' + thread.id;
    await mkdir(join(root,'editable-permission'),{recursive:true});
    for (const viaPhone of [true,false]) {
      permissionFeedback = undefined;
      requestPermission = {reason:'隔离目录权限验收',permissions:viaPhone
        ? {file_system:{write:[join(root,'editable-permission')]}} : {network:{enabled:true}}};
      const {turn} = await source.call('turn/start',{threadId:thread.id,input:[{type:'text',text:'验收原生权限卡'}]});
      const native = await until(() => {
        const req = permissions.find(p=>p.p.turnId === turn.id);
        if (!req && notices.some(n=>n.method==='turn/completed' && n.params.turn.id===turn.id))
          assert.fail('Missing native permission card: ' + (permissionFeedback || 'no permission response'));
        return req;
      });
      const card = await until(async () => (await phone.approvals(id)).items[0]);
      assert.equal(card.allowSession,true);
      assert.match(card.reason,viaPhone ? /editable-permission/ : /network/);
      if (browserCheck?.permission) await browserCheck.permission(id, viaPhone);
      if (viaPhone && !browserCheck?.permission) await phone.respond(card.id,'allowed-session',id);
      if (!viaPhone) native.answer({permissions:{},scope:'turn'});
      await until(() => notices.some(n=>n.method==='serverRequest/resolved' && n.params.requestId===native.key));
      await until(async () => !(await phone.approvals(id)).items.length);
      await browserCheck?.permissionClosed?.();
      await until(() => notices.some(n=>n.method==='turn/completed' && n.params.turn.id===turn.id));
    }
  }
  try {
    if (process.argv.includes('--async-questions')) {
      const {thread}=await source.call('thread/start',{cwd,historyMode:'paginated',sandbox:'read-only'});
      const session='session-codex-'+thread.id;
      // This loopback model cannot emit the hosted desktop's typed async question.
      // Supply only that single item. Status, steering, prior answers and turn history
      // come from a real native writer over a second app-server connection.
      const {asyncQuestions}=await import('../lib/codex/async-questions.js');
      let added;
      const prompts=asyncQuestions({root,withOwner:async (_s,_t,work)=>{
        const rpc=new CodexRpc(null,null,null,endpoint);
        try {return await work({async call(action,params){
          const reply=await rpc.call(action,params);
          if (action==='thread/turns/list' && added && reply.data[0]?.id===added.turn)
            reply.data[0].items.push(added.item);
          return reply;
        }});}
        finally {rpc.close();}
      }});
      try {
        for (const mode of ['phone-choice','phone-custom','phone-skip','desktop']) {
          partialReply=Promise.withResolvers();
          const {turn}=await source.call('turn/start',{threadId:thread.id,input:[{type:'text',text:'异步提问验收'}]});
          added={turn:turn.id,item:{type:'agentMessage',id:'async-'+turn.id,delivery:'async',questions:[{title:'选一个颜色',options:['蓝色','绿色']}]}};
          const [card]=await until(async()=>{const items=await prompts.list(session,thread.id);return items.length && items;});
          const q=card.questions[0], answer=mode==='phone-choice'?'绿色':mode==='phone-skip'?'':'自己的回答';
          const selection=[{id:q.id,selected:mode==='phone-choice'?[answer]:[],...(mode==='phone-custom'?{custom:answer}:{})}];
          if (mode==='desktop') {
            const text='<send_user_message_question_reply>\n'+JSON.stringify([{questionItemId:q.id,question:q.question,answer}])+'\n</send_user_message_question_reply>';
            await source.call('turn/steer',{threadId:thread.id,expectedTurnId:turn.id,input:[{type:'text',text}]});
          } else await prompts.respond(session,thread.id,card.id,selection);
          partialReply.resolve(); partialReply=undefined;
          await until(()=>notices.some(n=>n.method==='turn/completed' && n.params.turn.id===turn.id));
          const {data:[native]}=await source.call('thread/turns/list',{threadId:thread.id,limit:1,itemsView:'full'});
          assert.equal(native.id,turn.id);
          const accepted=native.items.filter(i=>i.type==='userMessage' && i.content.some(p=>p.text?.includes('<send_user_message_question_reply>')));
          assert.equal(accepted.length,1); assert.ok(accepted[0].content.some(p=>p.text?.includes(JSON.stringify(answer))));
          const saved=await until(async()=>(await phone.messages(session)).messages.find(m=>m.itemId===accepted[0].id));
          assert.deepEqual(saved.questionAnswers,[{id:q.id,question:q.question,answer}]);
          assert.equal(saved.text,answer || '已跳过');
          if (browserCheck?.quotedReply) await browserCheck.quotedReply(session,saved);
          assert.deepEqual(await prompts.list(session,thread.id),[]);
          await assert.rejects(prompts.respond(session,thread.id,card.id,selection),{status:409});
        }
        console.log('Async question fixture with native Codex writer: choice, custom answer, skip, desktop-first and one associated reply per turn passed.');
      } finally {partialReply?.resolve(); partialReply=undefined;}
    }
    const {thread} = await source.call('thread/start',{cwd,historyMode:'paginated',approvalPolicy:'on-request',sandbox:'read-only'});
    const id = 'session-codex-' + thread.id;
    for (const [i,endpoint] of ['phone','desktop','skip','desktop-skip','race'].entries()) {
      askOnNextTurn = true;
      const {turn} = await source.call('turn/start',{threadId:thread.id,input:[{type:'text',text:'同步提问 '+i}]});
      const native = await until(() => received.find(r=>r.p.turnId === turn.id));
      const card = await until(async () => (await phone.questions(id)).items[0]);
      const empty = endpoint.includes('skip');
      const selection = empty ? [] : ['手机选乙'];
      if (browserCheck && i < 4) {
        if (!i) await browserCheck.open(id);
        await browserCheck.question();
      }
      if (endpoint === 'race') {
        const mobile = phone.answer(id,card.id,[{id:'choice',selected:['手机选甲']}]);
        native.answer({answers:{choice:{answers:['手机选乙']}}});
        await mobile.catch(e => assert.equal(e.status,409));
      } else if (endpoint === 'phone' || endpoint === 'skip') {
        if (browserCheck) await browserCheck.answer(empty);
        else await phone.answer(id,card.id,[{id:'choice',selected:selection}]);
      } else native.answer({answers:{choice:{answers:selection}}});
      await until(() => notices.some(n=>n.method==='serverRequest/resolved' && n.params.requestId === native.key));
      await until(async () => !(await phone.questions(id)).items.length);
      if (browserCheck && i < 4) await browserCheck.closed();
      await assert.rejects(phone.answer(id,card.id,[{id:'choice',selected:[]}]),{status:409});
      await until(() => notices.some(n=>n.method==='turn/completed' && n.params.turn.id===turn.id));
      const decision = modelAnswers.get(native.p.itemId);
      if (endpoint === 'race') assert.ok(decision?.length === 1 && ['手机选甲','手机选乙'].includes(decision[0]));
      else assert.deepEqual(decision,selection);
      assert.deepEqual((await source.call('thread/queue/list',{threadId:thread.id})).data,[]);
      const rows = (await phone.messages(id)).messages;
      assert.deepEqual(rows.filter(r=>r.role==='user').map(r=>r.text),Array.from({length:i+1},(_,n)=>'同步提问 '+n));
    }

    if(process.argv.includes('--mcp-form')) {
      for(const desktopAnswers of [false,true]) {
        const handler=source.call('mcpServer/tool/call',{threadId:thread.id,server:'mobile_form',tool:'ask',arguments:{}});
        void handler.catch(()=>{});
        const native=await until(()=>forms.shift());
        const card=await until(async()=>(await phone.questions(id)).items.find(c=>c.form));
        if(desktopAnswers) native.answer({action:'decline',content:null,_meta:null});
        else if(browserCheck?.form) await browserCheck.form();
        else await phone.answer(id,card.id,{action:'accept',content:{enabled:false,count:3}});
        const result=await handler;
        const reply=JSON.parse(result.content[0].text);
        assert.equal(reply.action,desktopAnswers?'decline':'accept');
        if(!desktopAnswers) assert.deepEqual(reply.content,{enabled:false,count:3});
        await until(async()=>!(await phone.questions(id)).items.some(c=>c.id===card.id));
      }
      console.log('A real stdio MCP tool received the form values from the phone; declining on desktop also closed the mobile card.');
    }
    const waitFile = name => 'n=0; while [ ! -f '+name+' ] && [ "$n" -lt 180 ]; do sleep .1; n=$((n+1)); done';
    const lastCommand = ['printf "early-marker\\n"', 'sleep 1', 'printf "middle-marker\\n"',
      waitFile('show-next'), 'printf "view-marker\\n"', waitFile('finish-command'), 'printf "final-marker\\n"'].join('; ');
    const nextOutput = () => writeFile(join(cwd,'show-next'),'');
    const finishCommand = () => writeFile(join(cwd,'finish-command'),'');
    desktopActivity = {stage:'start',cmd:lastCommand,ready:Promise.withResolvers(),release:Promise.withResolvers()};
    const stop = new AbortController(), stream = phone.events(id,AbortSignal.any([stop.signal,deadline]));
    await stream.next();
    await source.call('turn/start',{threadId:thread.id,input:[{type:'text',text:'共享命令流水'}]});
    let callId;
    try {
      for await (const frame of stream) {
        const rows = frame.type === 'message' ? [frame] : frame.messages || [];
        const row = rows.find(r => r.name === '运行命令' && r.callId && r.phase === 'start' &&
          r.brief?.split('\n').some(line=>line==='middle-marker'));
        if (!row) {
          assert.ok(!rows.some(r=>r.name==='运行命令' && r.phase==='end'),'live output arrived after native command completion');
          continue;
        }
        callId = row.callId;
        const detail = await phone.call('session/step',{session:id,callId});
        assert.equal(detail.running,true); assert.match(detail.args,/工作目录/);
        assert.match(detail.output,/middle-marker/); assert.doesNotMatch(detail.output,/final-marker/);
        if (browserCheck) await browserCheck.output(nextOutput);
        break;
      }
    } finally { stop.abort(); await nextOutput(); await finishCommand(); desktopActivity.release.resolve(); }
    assert.ok(callId);
    const final = await until(async () => {
      const d=await phone.call('session/step',{session:id,callId}); return !d.running && d;
    });
    assert.equal(final.output,'early-marker\nmiddle-marker\nview-marker\nfinal-marker\n');
    if (browserCheck) await browserCheck.final();
    assert.match(final.args,/退出码  0/);
    const steps = (await phone.messages(id)).messages.filter(r=>r.callId === callId);
    assert.equal(steps.length,1);
    const other = await phone.newSession(cwd,crypto.randomUUID());
    await assert.rejects(phone.call('session/step',{session:other.id,callId}),{status:404});
    await until(() => notices.filter(n=>n.method==='turn/completed').length >= 6);
    partialReply = Promise.withResolvers();
    const cancel = new AbortController();
    const feed = phone.events(id,AbortSignal.any([cancel.signal,deadline]));
    try {
      await feed.next();
      const {turn} = await source.call('turn/start',{threadId:thread.id,input:[{type:'text',text:'共享正文增量'}]});
      for await (const frame of feed) {
        const text = frame.type === 'snapshot' ? frame.draft : ['delta','draft'].includes(frame.type) ? frame.text : '';
        if (text === '海风') {
          assert.ok(!notices.some(n=>n.method==='turn/completed' && n.params.turn.id===turn.id));
          break;
        }
      }
      partialReply.resolve();
      await until(() => notices.some(n=>n.method==='turn/completed' && n.params.turn.id===turn.id));
      assert.equal((await phone.messages(id)).messages.at(-1).text,'海风收到');
    } finally { cancel.abort(); partialReply.resolve(); partialReply = undefined; }
    console.log('Shared native desktop: both clients answered and skipped, pending replay and stale rejection, no extra user turn, live command output and final detail verified.');
    const settings = { model: 'gpt-5.4', reasoning_effort: 'low', developer_instructions: null };
    const run = (text, mode) => source.call('turn/start', {threadId:thread.id,
      input:[{type:'text',text}], collaborationMode:{mode, settings}});
    const turns = async () => (await source.call('thread/turns/list', {
      threadId:thread.id, sortDirection:'desc', limit:100, itemsView:'full',
    })).data;
    for (const action of ['phone-implement','phone-feedback','phone-skip','desktop-implement','desktop-skip']) {
      const body = '只回复计划验收 ' + action;
      proposedPlan = body;
      const {turn} = await run('拟定计划 ' + action, 'plan');
      await until(() => notices.some(n => n.method === 'turn/completed' && n.params.turn.id === turn.id));
      const card = await until(async () => (await phone.questions(id)).items.find(q => q.id.startsWith('plan/')));
      assert.ok(card.questions[0].intent.planText.includes(body));
      const count = (await turns()).length;
      const approve = [{id:'decision',selected:['是，实施此计划']}];
      const feedback = [{id:'decision',selected:['修改计划'],custom:'改为两行'}];
      if (action === 'phone-implement' && browserCheck) await browserCheck.plan(body);
      else if (action === 'phone-implement') {
        const attempts = await Promise.allSettled([phone.answer(id,card.id,approve), phone.answer(id,card.id,approve)]);
        assert.equal(attempts.filter(x=>x.status === 'fulfilled').length, 1);
        assert.equal(attempts.find(x=>x.status === 'rejected').reason.status, 409);
      } else if (action === 'phone-feedback') await phone.answer(id,card.id,feedback);
      else if (action === 'phone-skip') await phone.answer(id,card.id,[{id:'decision',selected:[]}]);
      else if (action === 'desktop-implement') await run('Please implement the plan.', 'default');
      else if (action === 'desktop-skip') await source.call('thread/settings/update',{threadId:thread.id,collaborationMode:{mode:'default',settings}});
      await until(async () => !(await phone.questions(id)).items.length);
      if (browserCheck && action === 'phone-implement') await browserCheck.planClosed();
      await assert.rejects(phone.answer(id,card.id,approve), {status:409});
      if (!action.endsWith('skip')) await until(async () => {
        const latest = (await turns())[0];
        return latest.id !== turn.id && latest.status === 'completed';
      });
      const history = await turns();
      assert.equal(history.length, count + (action.endsWith('skip') ? 0 : 1));
      if (!action.endsWith('skip')) assert.deepEqual(history[0].items.filter(i=>i.type==='userMessage')
        .flatMap(i=>i.content.map(c=>c.text.trim())),[action === 'phone-feedback' ? '改为两行' : 'Please implement the plan.']);
      const state = await source.call('thread/resume',{threadId:thread.id,excludeTurns:true});
      assert.equal(state.collaborationMode.mode, action === 'phone-feedback' ? 'plan' : 'default');
    }
    console.log('Native plans: phone implementation, feedback and skip, desktop implementation and dismissal, stale decisions and original-thread turn counts verified.');
    partialReply = Promise.withResolvers();
    try {
      const {turn} = await run('保持这一轮以核对队列','default');
      const queued = async () => (await source.call('thread/queue/list',{threadId:thread.id})).data;
      const fromDesk = crypto.randomUUID();
      const queuedPhoto = {type:'image',url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGPQDusGIgAGmwIZ4E7g0wAAAABJRU5ErkJggg=='};
      await source.call('thread/queue/add',{threadId:thread.id,clientUserMessageId:fromDesk,input:[{type:'text',text:'桌面排队'},queuedPhoto]});
      let phoneId = crypto.randomUUID();
      if (browserCheck) {
        await browserCheck.enqueue('下一轮');
        phoneId = await until(async () => (await queued()).find(q=>q.input[0].text === '下一轮')?.clientUserMessageId);
      } else await phone.send(id,'下一轮',phoneId);
      const before = await until(async () => {
        const q = (await phone.messages(id)).queue;
        return q.length === 2 && q[0].turnId === turn.id && q;
      });
      assert.deepEqual(before.map(q=>q.text),['桌面排队','下一轮']);
      assert.deepEqual((await queued()).map(q=>q.clientUserMessageId),[fromDesk,phoneId]);
      const legacy = browserCheck?.legacy;
      let submittedId = fromDesk;
      if (legacy) await browserCheck.editQueued();
      else {
        let draftId;
        if (browserCheck) await browserCheck.editQueued();
        else {
          draftId = crypto.randomUUID();
          const restored = await phone.queue(id,before[0].id,{kind:'take',revision:before[0].revision,draftId});
          assert.equal(restored.text,'桌面排队');
          assert.equal(restored.attachments[0].preview,queuedPhoto.url);
        }
        assert.deepEqual((await queued()).map(q=>q.clientUserMessageId),[phoneId]);
        assert.ok(!(await turns()).some(t=>t.items.some(i=>i.clientId === fromDesk)));
        if (browserCheck) await browserCheck.sendEdited();
        else await phone.send(id,'引导这一轮',draftId,[],undefined,'queue',{id:draftId,omit:[]});
        submittedId = await until(async () => (await queued()).find(q=>q.input[0].text === '引导这一轮')?.clientUserMessageId);
        assert.notEqual(submittedId,fromDesk);
        assert.deepEqual((await queued()).map(q=>q.clientUserMessageId),[phoneId,submittedId]);
      }
      const submitted = await until(async () => (await queued()).find(q=>q.input[0].text === '引导这一轮'));
      assert.equal(submitted.input[1].url,queuedPhoto.url);
      await assert.rejects(phone.queue(id,before[0].id,{kind:'remove',revision:before[0].revision}),{status:409});
      const edited = (await phone.messages(id)).queue.find(q=>q.text === '引导这一轮');
      if (browserCheck) await browserCheck.guideQueued();
      else await phone.queue(id,edited.id,{kind:'steer',revision:edited.revision,turnId:turn.id});
      await until(async () => (await queued()).length === 1);
      await source.call('thread/queue/add',{threadId:thread.id,clientUserMessageId:crypto.randomUUID(),input:[{type:'text',text:'撤回这一条'}]});
      const remove = (await phone.messages(id)).queue.find(q=>q.text === '撤回这一条');
      if (browserCheck) await browserCheck.removeQueued();
      else await phone.queue(id,remove.id,{kind:'remove',revision:remove.revision});
      await until(async () => (await queued()).every(q=>q.id !== remove.id));
      if (browserCheck?.clearEdited) {
        await source.call('thread/queue/add',{threadId:thread.id,clientUserMessageId:crypto.randomUUID(),
          input:[{type:'text',text:'删空排队草稿'},queuedPhoto]});
        await browserCheck.clearEdited();
        const fresh = await until(async ()=>(await queued()).find(q=>q.input[0]?.text==='清空后重新输入'));
        assert.deepEqual(fresh.input.map(p=>p.type),['text']);
        const freshItem = (await phone.messages(id)).queue.find(q=>q.id===fresh.id);
        await phone.queue(id,fresh.id,{kind:'remove',revision:freshItem.revision});
        assert.deepEqual((await queued()).map(q=>q.clientUserMessageId),[phoneId]);
      }
      partialReply.resolve(); partialReply = undefined;
      const done = await until(async () => {
        const rows = await turns();
        return rows.some(t=>t.status==='completed' && t.items.some(i=>i.clientId === phoneId)) && rows;
      });
      const seen = done.flatMap(t=>t.items.filter(i=>i.type==='userMessage').map(i=>({turn:t.id,id:i.clientId,text:i.content[0].text})));
      if (browserCheck && !legacy) assert.deepEqual(seen.filter(i=>i.text==='关闭排队后发送').map(i=>i.turn),[turn.id]);
      assert.deepEqual(seen.filter(i=>i.id === submittedId),[{turn:turn.id,id:submittedId,text:'引导这一轮'}]);
      if (!legacy) assert.ok(!seen.some(i=>i.id === fromDesk));
      assert.notEqual(seen.find(i=>i.id === phoneId).turn,turn.id);
      assert.ok(!seen.some(i=>i.text === '撤回这一条'));
      assert.ok(!seen.some(i=>i.text === '删空排队草稿'));
      assert.deepEqual(await queued(),[]);
      console.log('Shared native queue: desktop and phone entries, edit, stale action, withdraw, single same-turn steer and automatic next turn verified.');
    } finally { partialReply?.resolve(); partialReply = undefined; }
    // An edit can outlive the turn it was withdrawn from. No automatic next
    // turn may consume it, and sending from the now-idle composer starts once.
    if (!browserCheck?.legacy) {
      partialReply = Promise.withResolvers();
      try {
        const {turn} = await run('等这轮自然结束再重发','default');
        const original = crypto.randomUUID(), draftId = crypto.randomUUID();
        await phone.send(id,'等我改好才发',original);
        const [queued] = await until(async () => {
          const q = (await phone.messages(id)).queue; return q.length && q;
        });
        const action = {kind:'take',revision:queued.revision,draftId};
        assert.equal((await phone.queue(id,queued.id,action)).text,'等我改好才发');
        partialReply.resolve(); partialReply = undefined;
        await until(() => notices.some(n=>n.method === 'turn/completed' && n.params.turn.id === turn.id));
        assert.equal((await phone.messages(id)).queue.length,0);
        const oldTurns = await turns();
        assert.ok(!oldTurns.some(t => t.items.some(i => i.clientId === original)));
        await phone.send(id,'改好了再发送',draftId,[],undefined,'queue',{id:draftId,omit:[]});
        const completed = await until(async () => {
          const ts = await turns(); return ts[0]?.status === 'completed' && ts[0].items.some(i=>i.clientId===draftId) && ts;
        });
        assert.equal(completed.length,oldTurns.length+1);
        assert.equal(completed.flatMap(t=>t.items).filter(i=>i.clientId===draftId).length,1);
        console.log('Withdrawn draft stayed unsent through native turn completion and started exactly one turn on explicit send.');
      } finally { partialReply?.resolve(); partialReply=undefined; }
    }
    const models = (await phone.models(id)).groups[0].models;
    const offered = models.find(m=>m.serviceTiers?.some(t=>t.id==='priority')) || models[0];
    const setting = {provider:'codex', model:offered.id, reasoningEffort:offered.reasoning.defaultEffort};
    if (offered.serviceTiers?.some(t=>t.id==='priority')) setting.serviceTier = 'priority';
    await phone.selectModel(id, setting);
    const nativeSettings = await source.call('thread/resume',{threadId:thread.id,excludeTurns:true});
    assert.equal(nativeSettings.model, setting.model);
    assert.equal(nativeSettings.reasoningEffort, setting.reasoningEffort);
    if (setting.serviceTier) {
      assert.equal(nativeSettings.serviceTier,'priority');
      const modelState = () => phone.models(id).then(data=>data.current.serviceTier);
      await until(async ()=>(await modelState())==='priority');
      if (browserCheck?.speed) await browserCheck.speed('default');
      else await phone.selectModel(id,{...setting,serviceTier:'default'});
      const standard = await source.call('thread/resume',{threadId:thread.id,excludeTurns:true});
      assert.equal(standard.serviceTier,'default');
      const mid = crypto.randomUUID();
      await phone.send(id,'标准速度回环',mid);
      await until(()=>speedRequests.has('标准速度回环'));
      assert.equal(speedRequests.get('标准速度回环'),'default');
      await until(async()=> (await turns()).some(t=>t.status==='completed' && t.items.some(i=>i.clientId===mid)));
      await phone.selectModel(id,setting);
      await until(async()=>(await modelState())==='priority');
      const {default:def} = await phone.models(id);
      const turnCount = (await turns()).length;
      if (browserCheck?.resetModel) await browserCheck.resetModel();
      else await phone.selectModel(id,def);
      const reset = await source.call('thread/resume',{threadId:thread.id,excludeTurns:true});
      assert.equal(reset.model,def.model);
      assert.equal(reset.reasoningEffort,def.reasoningEffort);
      assert.equal(reset.serviceTier,def.serviceTier);
      assert.equal((await turns()).length,turnCount);
      await phone.selectModel(id,setting);
    }
    partialReply = Promise.withResolvers();
    try {
      const {turn} = await source.call('turn/start',{threadId:thread.id,input:[{type:'text',text:'从手机停止本轮'}]});
      if (setting.serviceTier) {
        await until(()=>speedRequests.has('从手机停止本轮'));
        assert.equal(speedRequests.get('从手机停止本轮'),'priority');
        console.log('Native Codex and loopback model confirmed standard and priority on their respective turns.');
      }
      await assert.rejects(phone.archive(id),{status:409});
      await phone.stop(id);
      const stopped = await until(() => notices.find(n => n.method === 'turn/completed' && n.params.turn.id === turn.id));
      assert.equal(stopped.params.turn.status,'interrupted');
    } finally { partialReply.resolve(); partialReply = undefined; }
    await phone.archive(id);
    assert.equal((await phone.call('sessions')).chats.find(c=>c.id===id).archived,true);
    await checkPermissions();
    console.log('Native file access was allowed for this session on mobile, and network access declined on desktop; both cards resolved.');
    console.log('Phone selected the native desktop model and effort and interrupted the same live turn.');
  } finally {
    desktopActivity?.release.resolve(); desktopActivity = undefined;
    source.close();
    if(!windowsTransport)await promisify(execFile)(binary,['app-server','daemon','stop'],{env,timeout:20000});
    sharedStarted = false;
  }
}

async function checkMacShortcut() {
  // Exercise the installed .app without opening or closing the user's real Codex window.
  const shim = join(root, 'desktop-process.cjs');
  const trace = join(root, 'open-arguments.json');
  const quit = join(root, 'desktop-exited');
  const stub = [
    "if (process.argv[2] === 'launch') {",
    " const cp = require('node:child_process'), original = cp.spawn;",
    ' cp.spawn = (exe, args, options) => {',
    "   if (exe !== '/usr/bin/open') return original(exe, args, options);",
    "   require('node:fs').writeFileSync(process.env.FIXTURE_OPEN, JSON.stringify(args));",
    "   return original(process.execPath, ['-e', \"const fs=require('node:fs'); const timer=setInterval(()=>{if(fs.existsSync(process.env.FIXTURE_QUIT)) clearInterval(timer)},50)\"], options);",
    " }; require('node:module').syncBuiltinESMExports();",
    '}',
  ].join('\n');
  await writeFile(shim, stub);
  const { desktop: expected } = JSON.parse(await readFile(join(data, 'gateway.json'), 'utf8'));
  const shortcut = join(data, 'Codex Mobile.app', 'Contents', 'MacOS', 'launch');
  const launcher = spawn(shortcut, [], {
    env: {
      ...env,
      NODE_OPTIONS: '--require ' + JSON.stringify(shim),
      FIXTURE_OPEN: trace,
      FIXTURE_QUIT: quit,
    },
    stdio: 'ignore',
  });
  children.add(launcher);
  const exited = once(launcher, 'exit');
  try {
    await online();
    let args;
    for (let i = 0; i < 80 && !args; i++) {
      try {
        args = JSON.parse(await readFile(trace, 'utf8'));
      } catch {
        await delay(50);
      }
    }
    assert.deepEqual(args, ['-W','--env','CODEX_APP_SERVER_USE_LOCAL_DAEMON=1','--env','CODEX_HOME='+home,'-a',expected]);
    sharedStarted = true;
    assert.equal(calls, 0);
  } finally {
    await writeFile(quit, '');
  }
  assert.equal((await exited)[0], 0);
  await online(false);
  console.log(
    'Installed Mac shortcut held the gateway on the empty homepage and stopped after the simulated window exited.'
  );
}

// Keep two native plugin owners and the original paired client open across a real installation.
async function checkRuntimeUpdate(phone, chat, info) {
  const original = fileURLToPath(new URL('..', import.meta.url));
  const staged = join(root,'next version');
  await mkdir(staged);
  for (const part of ['lib','public','scripts','package.json'])
    await cp(join(original,part),join(staged,part),{recursive:true});
  await symlink(join(original,'node_modules'),join(staged,'node_modules'),'junction');
  const panel = () => fetch(base+'/m/panel/status').then(r=>r.json());
  const before = await panel(), target = before.version.replace(/\d+$/, value => String(Number(value)+1));
  await writeFile(join(staged,'lib','codex','version.js'),"export const codexMobileVersion = '"+target+"';\n");
  const mid = crypto.randomUUID(), second = await startSession();
  let windowsClient, updatedHarness, disconnected = false;
  if (windowsTransport) {
    const {CodexRpc} = await import('../lib/codex/rpc.js');
    const {desktopEndpoint} = await import('../lib/codex/windows-bridge.js');
    const config=JSON.parse(await readFile(join(data,'gateway.json'),'utf8'));
    windowsClient = new CodexRpc(null,cwd,null,{url:desktopEndpoint(config)});
    await windowsClient.call('thread/loaded/list',{});
    windowsClient.on('disconnect',()=>{disconnected=true;});
  }
  const stop = new AbortController();
  const frames = phone.events(chat.id,AbortSignal.any([stop.signal,deadline]));
  partialReply = Promise.withResolvers();
  try {
    await frames.next();
    await phone.send(chat.id,'更新期间继续回复',mid);
    while ((await frames.next()).value?.text !== '海风') deadline.throwIfAborted();
    if (process.argv.includes('--bundled-update')) {
      const {startCodexCompanion} = await import(pathToFileURL(join(staged,'lib','codex-companion.js')).href);
      updatedHarness = startCodexCompanion({env:{...env,DSH_CODEX_MOBILE_DATA:data}});
    } else {
      await promisify(execFile)(process.execPath,[join(staged,'scripts','install-codex.js'),'--data',data],{env,timeout:30000});
    }
    let waiting;
    do { waiting = await panel(); if (waiting.update.phase !== 'waiting') await delay(100,undefined,{signal:deadline}); }
    while (waiting.update.phase !== 'waiting');
    assert.equal(waiting.version,before.version);
    assert.equal(waiting.update.target,target);
    assert.equal((await online()).epoch,info.epoch);
    partialReply.resolve(); partialReply=undefined;
    let final;
    for await (const frame of frames) {
      if (frame.type === 'message' && frame.role === 'assistant') final=frame.text;
      if (frame.type === 'working' && !frame.busy) break;
    }
    assert.equal(final,'海风收到');
    let after;
    do { after=await panel(); if(after.version!==target) await delay(100,undefined,{signal:deadline}); }
    while(after.version!==target);
    assert.equal(after.hostId,before.hostId); assert.deepEqual(after.devices,before.devices);
    assert.notEqual((await online()).epoch,info.epoch);
    assert.equal((await phone.messages(chat.id)).messages.at(-1).text,final);
    const count=calls;
    await phone.send(chat.id,'更新期间继续回复',mid);
    assert.equal(calls,count);
    const next=crypto.randomUUID();
    await phone.send(chat.id,'升级后继续',next);
    let page;
    do { await delay(100,undefined,{signal:deadline}); page=await phone.messages(chat.id); }
    while(page.busy || page.messages.at(-1)?.text !== '海风收到');
    assert.equal(page.messages.filter(m=>m.text==='升级后继续').length,1);
    assert.equal(calls,count+1);
    await checkDetachedModel(phone,cwd);
    if (windowsClient) { await windowsClient.call('thread/loaded/list',{}); assert.equal(disconnected,false); }
    console.log('Live installation waited for the streamed turn, switched to '+target+' with both desktop owners open, and accepted a new reply from the original pairing. Windows WebSocket exercised: '+!!windowsClient);
  } finally { stop.abort(); partialReply?.resolve(); partialReply=undefined; updatedHarness?.(); windowsClient?.close(); await second.close(); }
}

async function main() {
  await install();
  if(windowsTransport) {
    const file=join(data,'gateway.json'),config=JSON.parse(await readFile(file,'utf8'));
    await writeFile(file,JSON.stringify({...config,desktopTransport:'websocket'}),{mode:0o600});
  }
  if (process.platform === 'darwin' && process.argv.includes('--launcher')) await checkMacShortcut();
  const harness = process.argv.includes('--harness');
  const first = harness ? await startHarness() : await startSession();
  const info = await online();
  assert.equal(info.engine, 'codex');
  assert.equal(calls, 0);
  const pair = () =>
    fetch(base + '/m/panel/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json());
  const ticket = await pair();
  const phone = new MobileClient(base);
  await phone.pair(ticket.code);
  if (process.argv.includes('--project-folders')) {
    const {checkProjectFolders} = await import('./codex-project-picker-e2e.js');
    try { await checkProjectFolders({root, base, phone, pair}); }
    finally { await first.close(); }
    return;
  }
  await assert.rejects(new MobileClient(base).pair(ticket.code), { status: 401 });
  assert.deepEqual((await phone.workspaces()).roots, [cwd]);
  await assert.rejects(phone.newSession(root, crypto.randomUUID()), { status: 403 });
  const request = crypto.randomUUID(),
    chat = await phone.newSession(cwd, request);
  assert.equal((await phone.newSession(cwd, request)).id, chat.id);
  const abort = new AbortController();
  const stream = phone.events(chat.id, AbortSignal.any([abort.signal, deadline]));
  assert.equal((await stream.next()).value.type, 'snapshot');
  const mid = crypto.randomUUID();
  await Promise.all([phone.send(chat.id, '手机测试', mid), phone.send(chat.id, '手机测试', mid)]);
  let deltas = '',
    final = '';
  for await (const e of stream) {
    if (e.type === 'delta') deltas += e.text;
    if (e.type === 'message' && e.role === 'assistant') final = e.text;
    if (e.type === 'working' && !e.busy) {
      if (e.error) throw new Error(e.error);
      break;
    }
  }
  abort.abort();
  assert.equal(deltas, '海风收到');
  assert.equal(final, deltas);
  assert.equal(calls, 1);
  assert.deepEqual(
    (await phone.messages(chat.id)).messages.map((m) => m.text),
    ['手机测试', deltas]
  );
  assert.equal((await phone.delivery(chat.id, mid)).state, 'accepted');
  if (process.argv.includes('--hot-update')) {
    try { await checkRuntimeUpdate(phone,chat,info); } finally { await first.close(); }
    await online(false); return;
  }
  const second = await startSession();
  assert.equal((await online()).epoch, info.epoch);
  await first.close();
  if (harness) await delay(11_000, undefined, { signal: deadline });
  assert.equal((await online()).epoch, info.epoch);
  assert.equal((await phone.messages(chat.id)).messages.at(-1).text, final);
  await second.close();
  await online(false);
  await install();
  const reopened = await startSession();
  const after = await online();
  assert.equal(after.hostId, info.hostId);
  assert.notEqual(after.epoch, info.epoch);
  await phone.resume(phone.device);
  assert.deepEqual(
    (await phone.messages(chat.id)).messages.map((m) => m.text),
    ['手机测试', deltas]
  );
  await phone.send(chat.id, '手机测试', mid);
  assert.equal(calls, 1);
  if (process.argv.includes('--browser')) {
    const pw = await import(process.env.REPLICA_PLAYWRIGHT_PATH || 'playwright');
    const engine = process.env.REPLICA_BROWSER_ENGINE || 'chromium';
    const browser = await pw[engine].launch({
      headless: true,
      ...(engine === 'chromium' && process.env.REPLICA_BROWSER_PATH
        ? { executablePath: process.env.REPLICA_BROWSER_PATH }
        : {}),
    });
    try {
      const stable = process.env.CODEX_TEST_STABLE_PUBLIC;
      const context = await browser.newContext({
        ...pw.devices['iPhone 13'],
        defaultBrowserType: undefined,
        ...(stable ? { serviceWorkers: 'block' } : {}),
      });
      if (stable) {
        await context.route(base + '/m/**', async (route) => {
          const name = new URL(route.request().url()).pathname.slice(3) || 'index.html';
          if (!/^[a-zA-Z0-9_.-]+$/.test(name)) return route.continue();
          const file = join(stable, name);
          try {
            await readFile(file);
          } catch {
            return route.continue();
          }
          await route.fulfill({ path: file });
        });
      }
      const page = await context.newPage();
      await page.goto(base + '/m/');
      await page.locator('#code').fill((await pair()).code);
      await page.locator('#connect').tap();
      await page.locator('#chat').waitFor();
      if (await page.locator('#drawer').evaluate((el) => el.open)) await page.locator('#close').tap();
      await page.locator('#messages .user').getByText('手机测试', { exact: true }).waitFor();
      await page.locator('#text').fill('来自手机页面');
      if (!stable) partialReply = Promise.withResolvers();
      try {
        await page.locator('#send').tap();
        if (!stable) {
          await page.locator('#draft-body').getByText('海风', {exact:true}).waitFor();
          const speaker = page.locator('#draft .speaker');
          assert.equal(await speaker.innerText(), 'Codex');
          assert.ok(await speaker.evaluate(el => {
            const style = getComputedStyle(el, '::before');
            return style.maskImage === 'none' && style.backgroundImage.includes('/m/chatgpt-app.png');
          }));
        }
      } finally { partialReply?.resolve(); partialReply = undefined; }
      await page.waitForFunction(
        (author) =>
          document.querySelectorAll('#messages .assistant .speaker').length >= 2 &&
          [...document.querySelectorAll('#messages .assistant .speaker')].every((el) => el.textContent === author),
        stable ? 'DSH' : 'Codex'
      );
      assert.equal(await page.locator('#messages .assistant .md').last().textContent(), deltas);
      if (!stable) assert.equal(await page.locator('#agent-chip').isVisible(), false);
      assert.equal(calls, 2);
      await page.reload();
      await page.getByText('来自手机页面', { exact: true }).first().waitFor();
      if (!stable) {
        await page.locator('#plus').tap();
        await page.getByRole('button',{name:'选择技能'}).tap();
        await page.locator('#sheet-list button').filter({hasText:'mobile-fixture'}).tap();
        await page.locator('#codex-skills button').filter({hasText:'$mobile-fixture'}).tap();
        await page.locator('#plus').tap();
        await page.getByRole('button',{name:'工作区与会话工具'}).tap();
        await page.getByRole('button',{name:'回复时发送消息'}).tap();
        await page.getByRole('button',{name:'引导当前回复',exact:true}).tap();
        await page.locator('#plus').tap();
        await page.getByRole('button',{name:'工作区与会话工具'}).tap();
        await page.getByRole('button',{name:'回复时发送消息'}).tap();
        assert.equal(await page.getByRole('button',{name:'引导当前回复',exact:true}).getAttribute('aria-pressed'),'true');
        await page.getByRole('button',{name:'排队，下一轮发送'}).tap();
        const editButton=page.locator('#messages').getByRole('button',{name:'编辑消息',exact:true}).last();
        const draftField=page.locator('#text');
        await draftField.fill('保留已有草稿');
        await editButton.tap();
        await page.waitForFunction(()=>document.querySelector('#text').value==='来自手机页面');
        assert.equal(await page.getByRole('button',{name:'放弃编辑'}).count(),0);
        const beforeClear = calls;
        await draftField.fill('');
        await page.waitForFunction(()=>document.querySelector('#text').value==='' && document.querySelector('#queue-draft').hidden && !document.querySelector('#text').readOnly);
        assert.equal(calls,beforeClear);
        assert.equal(await page.locator('#sheet').isVisible(),false);
        await page.getByRole('button',{name:'从这一轮创建分支'}).first().waitFor();
        await page.locator('#open-more').tap();
        await page.getByRole('button',{name:'Codex 会话工具'}).tap();
        await page.getByRole('button',{name:'进度、文件改动与用量'}).tap();
        await page.locator('#sheet-title').getByText('进度与改动').waitFor();
        await page.locator('#sheet-close').tap();
        await page.locator('#plus').tap();
        await page.getByRole('button',{name:'工作区与会话工具',exact:true}).tap();
        await page.getByRole('button',{name:'搜索这条会话'}).tap();
        await page.locator('#text-entry-line').fill('来自手机页面');
        await page.locator('#text-entry [value=save]').tap();
        await page.locator('#sheet-list button').filter({hasText:'来自手机页面'}).first().tap();
        await page.locator('#sheet').waitFor({state:'hidden'});
        const selectedId=()=>page.evaluate(()=>sessionStorage.getItem('replica-session'));
        const original=await selectedId(), baseline=calls;
        await editButton.tap();
        await page.waitForFunction(()=>document.querySelector('#text').value==='来自手机页面');
        await draftField.fill('手机编辑并发送');
        await page.getByRole('button',{name:'发送',exact:true}).tap();
        await page.waitForFunction(id=>sessionStorage.getItem('replica-session')!==id,original);
        const branch=await selectedId();
        const editedGroup=page.locator('.user-group').filter({has:page.getByText('手机编辑并发送',{exact:true})});
        await editedGroup.waitFor();
        const completed = async id => {
          const deadline = AbortSignal.timeout(20000);
          for (;;) {
            const h=await phone.messages(id), input=h.messages.findLast(m=>m.text==='手机编辑并发送');
            const answer=input && h.messages.find(m=>m.turnId===input.turnId && m.role==='assistant' && m.text===deltas);
            if (!h.busy && answer) return answer;
            await delay(100,undefined,{signal:deadline});
          }
        };
        const answer = await completed(branch);
        const retryButton=page.locator('.assistant-group').filter({has:page.locator('[data-codex-item="'+answer.itemId+'"]')}).getByRole('button',{name:'重新回答',exact:true});
        await retryButton.tap();
        await page.waitForFunction(id=>sessionStorage.getItem('replica-session')!==id,branch);
        const alternative=await selectedId();
        await completed(alternative);
        const alternateInput=(await phone.messages(alternative)).messages.filter(m=>m.text==='手机编辑并发送');
        assert.equal(alternateInput.length,1);
        assert.equal(calls,baseline+2);
        assert.ok(!(await phone.messages(original)).messages.some(m=>m.text==='手机编辑并发送'));
        console.log('WebKit: cleared history edit left the composer empty, Send branched, one-tap retry delivered once and preserved both originals.');

      }
      await checkDesktopHistory(phone, async (id) => {
        await page.reload();
        await page.locator('#menu').tap();
        await page.getByRole('button', { name: '桌面测试项目', exact: true }).waitFor();
        await page.locator('[data-chat="' + id + '"] .chat-main').first().tap();
        await page.locator('#messages .user').getByText('桌面历史测试', { exact: true }).waitFor();
        const attached = page.locator('.user-group').filter({has:page.getByText('桌面历史测试',{exact:true})});
        const thumb = attached.getByRole('button',{name:'查看大图'});
        await attached.locator('.photo-thumb').first().scrollIntoViewIfNeeded();
        await thumb.tap();
        await page.waitForFunction(() => document.getElementById('viewer-img').naturalWidth === 2);
        await page.locator('#viewer').tap({position:{x:12,y:12}});
        await page.locator('#viewer').waitFor({state:'hidden'});
        await page.locator('.assistant .md').filter({ hasText: '海风收到' }).last().waitFor();
        if (stable) {
          await page.locator('.assistant .md').getByText('正在核对测试目录。',{exact:true}).waitFor();
          const run = page.locator('details.run').filter({has:page.locator('.step-head',{hasText:'运行命令'})}).first();
          await run.locator(':scope > summary').tap();
          await run.locator('.think > summary').first().tap();
          await run.getByText('核对测试目录',{exact:true}).waitFor();
        } else {
          const run = page.locator('.codex-work').filter({hasText:'正在核对测试目录。'}).first();
          assert.equal(await run.evaluate(el=>el.open),false);
          assert.match(await run.locator(':scope > summary').innerText(),/^用时 /);
          await run.locator(':scope > summary').tap();
          await run.locator('.codex-commentary').getByText('正在核对测试目录。',{exact:true}).waitFor();
          await run.locator('.codex-thought summary').getByText('核对测试目录',{exact:true}).waitFor();
          assert.deepEqual(await run.locator('.codex-work-body > *').evaluateAll(nodes=>nodes.slice(0,3).map(el=>el.classList[0])),
            ['codex-thought','codex-commentary','codex-tool']);
          assert.equal(await run.locator('.speaker, .turn-tools').count(),0);
          await run.locator(':scope > summary').tap();
          assert.equal(await run.getByText('正在核对测试目录。',{exact:true}).isVisible(),false);
          await page.locator('.assistant .md').filter({hasText:'海风收到'}).last().waitFor();
        }
        assert.equal(await page.locator('#text').evaluate((el) => el.readOnly), false);
        await page.locator('#questions input[value="手机选乙"]').check();
        await page.locator('#questions').getByRole('button',{name:'提交回答'}).tap();
        await page.locator('#questions form').waitFor({state:'hidden'});
      });
      const step = stable ? page.locator('.step').filter({has:page.locator('.step-head',{hasText:'运行命令'})}).last() :
        page.locator('.codex-tool').filter({hasText:'early-marker'}).last();
      await checkSharedDesktop(phone,{
        async open(id) {
          await page.goto(base+'/m/open/'+id);
          await page.locator('#messages .user').getByText('同步提问 0',{exact:true}).waitFor();
        },
        ...(!stable ? {
          async quotedReply(session,row) {
            await page.goto(base+'/m/open/'+session);
            const bubble=page.locator('.bubble.user.codex-question-reply[data-codex-item="'+row.itemId+'"]');
            await bubble.locator('blockquote').waitFor();
            assert.equal(await bubble.locator('blockquote').innerText(),row.questionAnswers[0].question);
            assert.equal(await bubble.locator('p').innerText(),row.text);
            const group=bubble.locator('..');
            assert.equal(await group.getByRole('button',{name:'编辑消息',exact:true}).count(),0);
            assert.equal(await group.getByRole('button',{name:'复制',exact:true}).count(),1);
            assert.equal(await bubble.count(),1);
          },
          async permission(id, viaPhone) {
            await page.goto(base+'/m/open/'+id);
            const card = page.locator('#approval form');
            await card.getByText('请求额外权限', {exact:true}).waitFor();
            const confirm = card.getByRole('button', {name:'确认选择'});
            assert.equal(await confirm.isDisabled(), true);
            if (viaPhone) {
              await card.getByLabel('本会话允许', {exact:true}).check();
              await confirm.tap();
            }
          },
          permissionClosed: () => page.locator('#approval form').waitFor({state:'hidden'}),
        } : {}),
        question:() => page.locator('#questions input[value="手机选乙"]').waitFor(),
        async form() {
          const card=page.locator('#questions form').filter({hasText:'测试表单'});
          await card.getByLabel('数量').fill('3');
          await card.getByLabel('启用').selectOption('false');
          await card.getByRole('button',{name:'提交表单'}).tap();
        },
        closed:() => page.locator('#questions form').waitFor({state:'hidden'}),
        async enqueue(text) {
          await page.locator('#queue').getByText(/桌面排队/).first().waitFor();
          await page.locator('#stop').waitFor({state:'visible'});
          assert.equal(await page.locator('#send').isVisible(),false);
          await page.locator('#image').setInputFiles({name:'图片.png',mimeType:'image/png',
            buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGPQDusGIgAGmwIZ4E7g0wAAAABJRU5ErkJggg==','base64')});
          const removePhoto = page.getByRole('button',{name:'移除这张图片'});
          await removePhoto.waitFor();
          assert.equal(await page.locator('#text').inputValue(),'');
          assert.equal(await page.getByRole('button',{name:'发送',exact:true}).isVisible(),true);
          assert.equal(await page.locator('#stop').isVisible(),false);
          await removePhoto.tap();
          await page.locator('#stop').waitFor({state:'visible'});
          await page.locator('#text').fill(text);
          assert.equal(await page.locator('#stop').isVisible(),false);
          await page.getByRole('button',{name:'发送',exact:true}).tap();
          await page.locator('#stop').waitFor({state:'visible'});
          await page.locator('#queue').getByText(/下一轮/).first().waitFor();
        },
        legacy:!!stable,
        ...(!stable ? {async resetModel() {
          await page.locator('#model-chip').tap();
          await page.getByRole('button',{name:'重置为默认'}).tap();
          await page.waitForFunction(()=>document.querySelector('#codex-model-reset').hidden &&
            !document.querySelector('#model-panel').hasAttribute('aria-busy') && !document.querySelector('#model-panel-note').textContent);
          await page.keyboard.press('Escape');
        }, async clearEdited() {
          await page.locator('#text').fill('取回前的草稿');
          const row = page.locator('#queue .cq-bar').filter({hasText:'删空排队草稿'});
          await row.getByRole('button',{name:'排队消息详情'}).tap();
          await page.getByRole('menuitem',{name:'编辑消息'}).tap();
          await page.waitForFunction(()=>document.querySelector('#text').value==='删空排队草稿');
          await page.locator('#text').fill('');
          const attachment = page.locator('#queue-draft').getByRole('button',{name:/移除/});
          await attachment.waitFor();
          await context.setOffline(true);
          try {
            await attachment.tap();
            await page.waitForFunction(()=>document.querySelector('#text').value==='' && document.querySelector('#queue-draft').hidden && !document.querySelector('#text').readOnly);
          } finally { await context.setOffline(false); }
          await page.reload();
          await page.locator('#model-chip').waitFor();
          await page.waitForFunction(()=>document.querySelector('#text')?.value==='' && !document.querySelector('#text').readOnly);
          await page.locator('#text').fill('清空后重新输入');
          await page.getByRole('button',{name:'发送',exact:true}).tap();
          await page.waitForFunction(()=>document.querySelector('#text').value==='');
        }, async speed(tier) {
          await page.locator('#model-chip').tap();
          const speed = page.getByLabel('Codex 速度');
          await speed.waitFor();
          await speed.selectOption(tier);
          await page.waitForFunction(()=>document.querySelector('#model-panel')?.getAttribute('aria-busy') !== 'true' &&
            document.querySelector('#model-speed')?.value === 'default' && !document.querySelector('#model-panel-note')?.textContent);
          await page.keyboard.press('Escape');
        }} : {}),
        async editQueued() {
          if (!stable) await page.locator('#text').fill('保留先写好的草稿');
          const q = page.locator('#queue');
          await q.getByText(/桌面排队/).first().waitFor();
          const more = q.getByRole('button',{name:'排队消息详情'}).first();
          if (!stable || await more.count()) {
            assert.equal(await q.evaluate(el=>el.nextElementSibling?.id),'composer');
            await page.waitForFunction(() => {
              const q = document.getElementById('queue');
              return q && q.scrollWidth <= q.clientWidth && [...q.querySelectorAll('.cq-bar button')].every(
                button => button.getBoundingClientRect().width >= 44 && button.getBoundingClientRect().height >= 44);
            });
            await more.tap();
            if (stable) await q.getByRole('button',{name:'编辑消息',exact:true}).tap();
            else {
              const menu = page.getByRole('menu',{name:'排队消息详情'}), guide=q.locator('.cq-bar').first().getByRole('button',{name:'引导',exact:true});
              assert.equal(await guide.isEnabled(),true);
              assert.deepEqual(await menu.getByRole('menuitem').allTextContents(),['编辑消息','在侧边聊天中打开','关闭排队']);
              assert.equal(await menu.getByText('桌面排队',{exact:true}).count(),0);
              const box = await menu.boundingBox(), viewport=page.viewportSize();
              assert.ok(box.x >= 0 && box.y >= 0 && box.x+box.width <= viewport.width+1 && box.y+box.height <= viewport.height+1);
              await page.setViewportSize({width:1280,height:800});
              await page.waitForFunction(()=>{
                const m=document.querySelector('.cq-menu'); if (!m) return false;
                const r=m.getBoundingClientRect();
                return r.left>=0 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1 && m.contains(document.elementFromPoint(r.left+20,r.top+18));
              });
              await page.setViewportSize(viewport);
              await menu.getByRole('menuitem',{name:'关闭排队'}).tap();
              await page.locator('#text').fill('关闭排队后发送');
              await page.getByRole('button',{name:'发送',exact:true}).tap();
              await page.waitForFunction(()=>document.querySelector('#text').value==='');
              await page.locator('#text').fill('保留先写好的草稿');
              await more.tap();
              await menu.getByRole('menuitem',{name:'启用队列模式'}).tap();
              await more.tap(); await page.keyboard.press('Escape');
              await menu.waitFor({state:'detached'});
              await more.tap();
              await menu.getByRole('menuitem',{name:'编辑消息',exact:true}).tap();
            }
          } else await q.getByRole('button',{name:'编辑',exact:true}).first().tap();
          if (stable) {
            const form = page.locator('#text-entry');
            await form.locator('textarea').fill('引导这一轮');
            await form.locator('[value="save"]').tap();
            return;
          }
          await page.waitForFunction(() => document.getElementById('text').value === '桌面排队');
          assert.equal(await page.locator('#text-entry').isVisible(),false);
          await page.locator('#queue-draft img').waitFor();
          await q.getByText('桌面排队',{exact:true}).first().waitFor({state:'detached'});
          await page.locator('#text').fill('引导这一轮');
          await page.reload();
          await page.waitForFunction(() => document.getElementById('text')?.value === '引导这一轮');
          assert.equal(await page.locator('#queue-draft img').count(),1);
        },
        async sendEdited() {
          await page.getByRole('button',{name:'发送',exact:true}).tap();
          await page.waitForFunction(() => document.getElementById('text')?.value === '' && !document.getElementById('text').readOnly);
          assert.equal(await page.locator('#queue-draft').isVisible(),false);
          await page.locator('#text').fill('');
        },
        async guideQueued() {
          const edited = page.locator('#queue .cq-bar, #queue .queued-row').filter({hasText:'引导这一轮'});
          await edited.getByRole('button',{name:/^(引导|现在插话)$/}).tap();
        },
        async removeQueued() {
          const q = page.locator('#queue');
          await q.getByText(/撤回这一条/).first().waitFor();
          await q.getByRole('button',{name:/^撤回(排队消息)?$/}).last().tap();
        },
        async plan(body) {
          const form = page.locator(stable ? '#questions form' : '#plan-review form');
          if (!stable && !await form.isVisible()) {
            const open = page.getByRole('button',{name:'查看待确认计划'});
            await Promise.race([open.waitFor(),form.waitFor()]);
            if (!await form.isVisible()) await open.tap();
          }
          await form.getByText('实施此计划？',{exact:true}).waitFor();
          await (stable ? page.locator('#messages .md') : form.locator('.review-detail')).getByText(body,{exact:true}).last().waitFor();
          await form.getByLabel('是，实施此计划',{exact:true}).check();
          await form.getByRole('button',{name:stable ? '提交回答' : '确认选择'}).tap();
        },
        planClosed:() => page.locator(stable ? '#questions form' : '#plan-review[open]').waitFor({state:'hidden'}),
        async answer(skip) {
          const card = page.locator('#questions');
          if (skip && !stable) return card.getByRole('button', { name:'跳过', exact:true }).tap();
          await (skip ? card.getByLabel('跳过此题') : card.locator('input[value="手机选乙"]')).check();
          await card.getByRole('button',{name:'提交回答'}).tap();
        },
        async output(nextOutput) {
          const run = stable ? page.locator('details.run').filter({has:page.locator('.step-head',{hasText:'运行命令'})}).last() : page.locator('.codex-work').filter({has:step}).last();
          await run.waitFor();
          if (!stable) assert.equal(await run.evaluate(el=>el.open),true);
          if (!await run.evaluate(el=>el.open)) await run.locator(':scope > summary').tap();
          await step.locator(stable?'.step-head':'summary').tap();
          await step.locator(stable?'.step-detail':'.codex-output').waitFor();
          await nextOutput();
          await page.waitForFunction(()=>[...document.querySelectorAll('.step.open .step-detail,.codex-tool[open] .codex-output')].some(
            el=>!el.hidden && el.textContent.split('\n').includes('view-marker')));
          await step.getByRole('button',{name:'完整参数与结果'}).tap();
          await page.waitForFunction(()=>document.querySelector('#inspection-text')?.textContent.includes('工作目录') &&
            document.querySelector('#inspection-text').textContent.split('\n').includes('view-marker'));
          await page.locator('#inspection-close').tap();
        },
        async final() {
          const run=stable ? page.locator('details.run').filter({has:page.locator('.step-head',{hasText:'运行命令'})}).last() : page.locator('.codex-work').filter({has:step}).last();
          if (!await run.evaluate(el=>el.open)) await run.locator(':scope > summary').tap();
          await step.getByRole('button',{name:'完整参数与结果'}).tap();
          await page.waitForFunction(()=>document.querySelector('#inspection-text')?.textContent.split('\n').includes('final-marker'));
          await page.locator('#inspection-close').tap();
        }
      });
      console.log(
        engine +
          (stable ? ' stable DSH shell' : ' phone viewport') +
          ': paired, sent, rendered Codex response and reloaded history.'
      );
    } finally {
      await browser.close();
    }
  }
  if (process.argv.includes('--switch')) {
    const { checkPairedComputers } = await import('./paired-computers-browser-e2e.js');
    const { withPhoneHost } = await import('./phone-host-fixture.js');
    const { createStore } = await import('../lib/store.js');
    const store = await createStore(join(data, 'state'), { workspace: cwd });
    await withPhoneHost((harness) =>
      checkPairedComputers(harness, { root: data, base, a: cwd, store, client: phone })
    );
    console.log('One phone shell switched between isolated Harness and Codex gateways.');
  }
  if (!process.argv.includes('--browser') && !process.argv.includes('--conversation-tools')) await checkDesktopHistory(phone);
  console.log('Desktop project, history paging, same-thread follow-up, writer handoff, deduplication and archive checks passed.');
  if (!process.argv.includes('--browser') && !process.argv.includes('--capabilities') && !process.argv.includes('--conversation-tools')) await checkSharedDesktop(phone);
  partialReply = Promise.withResolvers();
  try {
    await phone.send(chat.id,'手机发起一轮',crypto.randomUUID());
    for (const text of ['手机排队甲','手机排队乙','手机引导']) await phone.send(chat.id,text,crypto.randomUUID());
    const active = await phone.messages(chat.id);
    assert.deepEqual(active.queue.map(q=>q.text),['手机排队甲','手机排队乙','手机引导']);
    const guide = active.queue[2];
    if(process.argv.includes('--capabilities') || process.argv.includes('--conversation-tools')) {
      const sideMid=crypto.randomUUID();
      await phone.send(chat.id,'只在侧边执行',sideMid);
      const sideRow=(await phone.messages(chat.id)).queue.find(r=>r.text==='只在侧边执行');
      const op={session:chat.id,itemId:sideRow.id,revision:sideRow.revision};
      const side=await phone.call('codex/side-transfer',op);
      assert.equal((await phone.call('codex/side-transfer',op)).session,side.session);
      const related=await phone.call('codex/children',{session:chat.id});
      const child=related.items.find(t=>t.relation==='side');
      assert.ok(child);
      assert.equal((await phone.call('codex/side-open',{session:chat.id,child:child.id})).session,side.session);
      const sidePage=await phone.messages(side.session);
      assert.equal(sidePage.messages.filter(m=>m.text==='只在侧边执行').length,1);
      const main=await phone.messages(chat.id);
      assert.ok(main.busy);assert.ok(!main.queue.some(m=>m.id===sideRow.id));
      assert.ok(!main.messages.some(m=>m.text==='只在侧边执行'));
      console.log('Native attached side chat ran queued message once while parent kept streaming.');
    }
    await phone.queue(chat.id,active.queue[1].id,{kind:'move',offset:-1,neighbor:active.queue[0].id,revision:active.queue[1].revision});
    assert.deepEqual((await phone.messages(chat.id)).queue.map(q=>q.text),['手机排队乙','手机排队甲','手机引导']);
    await phone.queue(chat.id,guide.id,{kind:'steer',revision:guide.revision,turnId:guide.turnId});
    partialReply.resolve(); partialReply = undefined;
    let latest;
    do {
      await delay(100,undefined,{signal:deadline});
      latest = await phone.messages(chat.id);
    } while (latest.busy || latest.queue.length || !latest.messages.some(m=>m.text === '手机排队甲'));
    assert.deepEqual(latest.messages.filter(m=>m.role==='user').slice(-4).map(m=>m.text),
      ['手机发起一轮','手机引导','手机排队乙','手机排队甲']);
    console.log('Phone-owned Codex chat: queued two subsequent turns in order and steered the selected third item exactly once.');
  } finally { partialReply?.resolve(); partialReply = undefined; }
  if(!process.argv.includes('--browser')) {
    const {checkCodexCapabilities}=await import('./codex-capabilities-e2e.js');
    await checkCodexCapabilities(phone,{root,cwd,chat,signal:deadline,setReviewOutput:output => { reviewOutput = output; }});
    if(process.argv.includes('--capabilities') || process.argv.includes('--conversation-tools')) {
      desktopActivity={stage:'start',ready:Promise.withResolvers(),release:Promise.withResolvers(),cmd:process.platform==='win32'?'ping -n 46 127.0.0.1':'sleep 45',yieldMs:100};
      try {
        await phone.send(chat.id,'后台终端验证',crypto.randomUUID());
        await Promise.race([desktopActivity.ready.promise,delay(15000).then(()=>{throw new Error('未启动终端夹具');})]);
        const list=()=>phone.call('codex/terminals',{session:chat.id});
        const t=(await list()).items.find(t=>t.command.includes(process.platform==='win32'?'ping':'sleep'));
        assert.ok(t,'后台终端应包含本轮进程');
        await phone.call('codex/terminate',{session:chat.id,processId:t.processId,itemId:t.itemId});
        for(let i=0;i<20 && (await list()).items.some(v=>v.processId===t.processId);i++) await delay(100);
        assert.ok(!(await list()).items.some(v=>v.processId===t.processId));
        console.log('Listed and terminated the specific native background terminal with the parent turn still alive.');
      } finally {desktopActivity.release.resolve();desktopActivity=undefined;}
    }
  }
  let lastOwner = reopened;
  if (harness) {
    const transcript = async () => (await phone.messages(chat.id)).messages
      .filter(message => ['user','assistant'].includes(message.role) && typeof message.text === 'string')
      .map(({role,text}) => [role,text]);
    const before = await transcript();
    assert.ok(before.length);
    lastOwner = await startHarness();
    await reopened.close();
    await delay(11_000, undefined, { signal: deadline });
    assert.equal((await online()).epoch, after.epoch);
    assert.deepEqual(await transcript(), before);
    console.log('Harness alone streamed both engines. Either startup order shared one Codex gateway; the surviving owner kept the original phone pairing and conversation.');
  }
  const revoked = await fetch(base + '/m/panel/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: phone.device.id }),
  });
  assert.equal(revoked.status, 200);
  await assert.rejects(phone.call('sessions'), { status: 401 });
  await lastOwner.close();
  await online(false);
  if (harness) {
    await promisify(execFile)(binary, ['plugin', 'remove', 'codex-mobile@dsh-mobile'], {cwd, env, timeout:15000});
    const disabled = await startHarness(false);
    try {
      await delay(2500, undefined, {signal:deadline});
      assert.equal(await online(false), null);
    } finally { await disabled.close(); }
    console.log('After removing the Codex plugin, Harness still streamed a reply and the Codex gateway stayed offline.');
  }
  console.log(
    'Codex App Server + installed session plugin + encrypted PWA client: pairing, duplicate starts/sends, streaming, restart, history, and revocation passed (loopback model).'
  );
}
try { await main(); } catch (e) {
  const log = await readFile(join(data, 'gateway.log'), 'utf8').catch(() => '');
  if (log) console.error(log.slice(-2000));
  throw e;
} finally {
  if (sharedStarted) await promisify(execFile)(binary,['app-server','daemon','stop'],{env,timeout:8000}).catch(() => {});
  for (const c of children) {
    if (c.exitCode === null) c.kill();
  }
  model.closeAllConnections();
  model.close();
  // The detached gateway releases its final lease asynchronously.
  await online(false, AbortSignal.timeout(16000)).catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
