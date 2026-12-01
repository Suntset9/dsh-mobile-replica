import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexPlans } from '../lib/codex/plans.js';
import { codexQuestions } from '../lib/codex/questions.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'codex-plan-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const state = { item:{type:'plan',id:'item',text:'方案'}, mode:'plan', status:'idle', queue:[], writes:[] };
  const rpc = { async call(method, params) {
    switch (method) {
      case 'thread/timeline/list': return {data:[{type:'item',turnId:'turn',item:state.item},
        {type:'turnCompleted',turnId:'turn',status:'completed'}]};
      case 'thread/queue/list': return {data:state.queue};
      case 'thread/resume': return {thread:{id:params.threadId,status:{type:state.status}},
        collaborationMode:{mode:state.mode,settings:{model:'test',reasoning_effort:'low',developer_instructions:null}}};
      case 'turn/start': case 'thread/settings/update':
        state.writes.push(method);
        if (state.error) throw state.error;
        return {};
      default: throw new Error('Unexpected RPC ' + method);
    }
  } };
  const create = () => codexQuestions({ notify() {}, resolve: async native => ({native, archived:state.archived}),
    plans:codexPlans({root, reader:rpc, withOwner:(_session,_native,fn) => state.closed ? undefined : fn(rpc)}) });
  return {view:create(),create,state};
}
const accept = [{id:'decision',selected:['是，实施此计划']}];

test('only the latest typed plan in a writable idle thread can be implemented', async t => {
  const {view,state} = await fixture(t);
  const [plan] = await view.list('a','phone','full');
  for (const tier of ['readonly','approve']) {
    assert.deepEqual(await view.list('a','phone',tier),[]);
    await assert.rejects(view.respond('a',plan.id,accept,tier),{status:403});
  }
  await assert.rejects(view.respond('b',plan.id,accept,'full'),{status:409});
  for (const patch of [{archived:true},{status:'active'},{queue:[{}]},{closed:true},{mode:'default'},
    {item:{type:'agentMessage',text:'<proposed_plan>方案</proposed_plan>',id:'item'}},
    {item:{...state.item,text:'改过的方案'}}]) {
    const before = {...state};
    Object.assign(state,patch);
    if (patch.item?.type !== 'plan') assert.deepEqual(await view.list('a','phone','full'),[]);
    await assert.rejects(view.respond('a',plan.id,accept,'full'),{status:409});
    for (const key of Object.keys(patch)) state[key] = before[key];
  }
  assert.deepEqual(state.writes,[]);
});

test('an ambiguous native response stays claimed across restarts, an explicit refusal can be retried', async t => {
  const {view,create,state} = await fixture(t);
  const [plan] = await view.list('a','phone','standard');
  await assert.rejects(view.respond('a',plan.id,[{id:'decision',selected:['修改计划']}],'standard'),{status:400});
  state.error = Object.assign(new Error('明确拒绝'),{rpcCode:-32602});
  await assert.rejects(view.respond('a',plan.id,accept,'standard'),/明确拒绝/);
  assert.equal((await create().list('a','phone','standard'))[0].id,plan.id);
  state.error = Object.assign(new Error('连接断开'),{status:503});
  await assert.rejects(view.respond('a',plan.id,accept,'standard'),/连接断开/);
  const reopened = create();
  assert.deepEqual(await reopened.list('a','phone','standard'),[]);
  await assert.rejects(reopened.respond('a',plan.id,accept,'standard'),{status:409});
  assert.deepEqual(state.writes,['turn/start','turn/start']);
});
