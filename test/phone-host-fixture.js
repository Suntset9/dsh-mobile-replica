import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { MobileClient } from '../public/client.js';
import { createStore } from '../lib/store.js';
import { stateRoot, workspaceRoot } from '../lib/paths.js';
import { localModel } from './local-model.js';

export async function until(check, description, ms = 12000) {
  const end = Date.now() + ms;
  do {
    const value = await check();
    if (value) return value;
    await delay(45);
  } while (Date.now() < end);
  throw new Error('等待逾时：' + description);
}

export async function withPhoneHost(run, { market, privateMarketIndex, hotReload = true, marketService = true, respond } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'replica-phone-host-')));
  const home = join(root, 'home'), a = join(root, 'Alpha'), b = join(root, 'Beta');
  for (const dir of [a, b, join(home, 'storages')]) await mkdir(dir, { recursive: true });
  const time = new Date().toISOString();
  const row = (path, title) => ({ path, title, sessionIds: [], createdAt: time, updatedAt: time });
  const registry = join(home, 'storages', 'workspace.json');
  await writeFile(registry, JSON.stringify({
    unit: { name: 'workspace', version: 2 }, global: { initialized: true, defaultWorkspaceId: 'alpha', workspaceIds: ['alpha', 'beta'] },
    tables: { workspaces: { alpha: row(a, '项目 A'), beta: row(b, '项目 B') } },
  }), { flag: 'wx' });
  const model = await localModel(respond || (body => {
    const last = body.messages.at(-1)?.content;
    const blocks = typeof last === 'string' ? [{ type: 'text', text: last }] : last || [];
    const input = blocks.filter(block => block.type === 'text').map(block => block.text).join(' ');
    if (!blocks.some(block => block.type === 'tool_result')) {
      if (input.includes('fixture-start-child')) return {tool:'subagent',args:{description:'Fixture child',prompt:'Reply with a short acknowledgement.'}};
      if (input.includes('fixture-present')) return {tool:'present',args:{files:[{path:'fixture.png'}]}};
      if (input.includes('fixture-link')) return {text:'![图片](fixture.png) [资料](https://example.test/reference)'};
      if (input.includes('fixture-ask')) return { tool: 'ask_user_question', args: { questions: [
        { id: 'color', question: '选择颜色', options: [{ label: '蓝' }, { label: '红' }] },
        { id: 'parts', question: '选择模块', multi_select: true, options: [{ label: '甲' }, { label: '乙' }] },
        { id: 'notes', question: '填写备注' },
      ] } };
      if (input.includes('fixture-review')) return { tool: 'exit_plan_mode', args: { plan: '# 手机验收计划\n\n先验证收发，再验证历史。' } };
    }
    return { text: '本地模型已完成' };
  }));
  const profile=join(home,'profiles','replica');
  await mkdir(profile,{recursive:true});
  const marketPatches=market ? [
    ...(!hotReload ? [{id:'hmr',disabled:true}] : []),
    {id:'plugin-manager', config:{registry:market, fallbackRegistries:[]}},
    ...(marketService ? [{insert:[{id:'fixture-plugin-market',name:'@deepseek-ai/dsh-plugin-market',config:{indexes:[market+'index.json']}}]}] : [])
  ] : [];
  await writeFile(join(profile,'cordis.patch.yml'),JSON.stringify([...marketPatches,{id:'llm-pi-ai',disabled:false,config:{providers:{
    'fixture-vision':{api:'anthropic-messages',baseURL:model.url,apiKeyEnv:'DEEPSEEK_API_KEY',models:[{id:'fixture-vision',name:'Fixture Vision',input:['text','image'],contextWindow:32000,maxTokens:2000}]}
  }}}, {insert:[{id:'fixture-mobile-approval',name:fileURLToPath(new URL('./approval-host-fixture.js',import.meta.url))}]}]),{flag:'wx'});
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['scripts/start.js'], {
    stdio: ['ignore', 'pipe', 'pipe'], cwd: new URL('../', import.meta.url),
    env: { ...process.env, REPLICA_PRIVATE_MARKET_INDEX:privateMarketIndex || '', ...(market ? {npm_config_registry:market,npm_config_store_dir:join(root,'pnpm-store'),XDG_CACHE_HOME:join(root,'cache'),XDG_DATA_HOME:join(root,'data'),CI:'true'} : {}), DSH_HOME: home, REPLICA_PORT: String(port), REPLICA_DATA: root,
      DEEPSEEK_BASE_URL: model.url, DEEPSEEK_API_KEY: 'loopback-fixture', REPLICA_VERBOSE: '1' },
  });
  let log = '';
  for (const output of [child.stdout, child.stderr]) output.on('data', chunk => { log = (log + chunk).slice(-4500); });
  const closed = once(child, 'exit');
  try {
    const store = await createStore(stateRoot(home), { workspace: workspaceRoot(home) });
    const client = new MobileClient(base);
    await until(async () => {
      if (child.exitCode !== null) throw new Error('DSH 已退出');
      try { await client.connect(store.hostId); return true; } catch { return false; }
    }, '隔离 DSH 启动', 35000);
    await client.pair(store.invite());
    return await run({ client, store, base, a, b, registry, model, root });
  } catch (error) {
    console.error(log); throw error;
  } finally {
    child.kill('SIGTERM'); await closed;
    model.server.closeAllConnections(); await new Promise(resolve => model.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}
