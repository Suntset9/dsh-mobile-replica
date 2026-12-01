import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { queueActions } from '../lib/codex/queue.js';

test('a lost native steer response is reconciled after restart without resending the content', async t => {
  const root = await mkdtemp(join(tmpdir(),'codex-queue-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const entry = {id:'queued',clientUserMessageId:'mobile-id',
    input:[{type:'text',text:'原文'},{type:'mention',name:'file',path:'/test/file'}],
    responsesapiClientMetadata:{source:'desktop'}};
  let queue = [entry], attempts = 0, delivered = false;
  const rpc = {async call(method, params) {
    if (method === 'thread/queue/list') return {data:structuredClone(queue)};
    if (method === 'thread/items/list') return {data:delivered ? [{item:{type:'userMessage',clientId:'mobile-id'}}] : []};
    if (method === 'turn/steer') {
      attempts++;
      assert.deepEqual(params.input,entry.input);
      assert.deepEqual(params.responsesapiClientMetadata,entry.responsesapiClientMetadata);
      throw new Error('lost acknowledgement');
    }
    if (method === 'thread/queue/delete') { queue=[]; return {deleted:true}; }
    assert.fail('unexpected call '+method);
  }};
  let actions = queueActions(root);
  const [item] = actions.view(await actions.rows(rpc,'thread'),{threadId:'thread',turnId:'turn'});
  assert.ok(item.hasAttachments);
  await assert.rejects(actions.change(rpc,'thread',item.id,{kind:'edit',content:[{type:'text',text:'new'}]}),{status:409});
  const action = {kind:'steer',revision:item.revision,turnId:'turn'};
  await assert.rejects(actions.change(rpc,'thread',item.id,action,()=> 'turn'),/lost acknowledgement/);
  actions = queueActions(root);
  await assert.rejects(actions.change(rpc,'thread',item.id,action,()=> 'turn'),{status:409});
  assert.equal((await actions.rows(rpc,'thread')).length,1);
  delivered = true;
  assert.deepEqual(await actions.rows(rpc,'thread'),[]);
  assert.equal(attempts,1);
  assert.equal(queueActions(root).held('thread',item.id),false);
});
