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
    if (method === 'thread/queue/update') { entry.input = params.input; return {}; }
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
  const view = async () => actions.view(await actions.rows(rpc,'thread'),{threadId:'thread',turnId:'turn'})[0];
  let item = await view();
  assert.ok(item.hasAttachments);
  await actions.change(rpc,'thread',item.id,{kind:'edit',revision:item.revision,content:[{type:'text',text:'新正文'}]});
  assert.deepEqual(entry.input,[{type:'text',text:'新正文'},{type:'mention',name:'file',path:'/test/file'}]);
  await assert.rejects(actions.change(rpc,'thread',item.id,{kind:'remove',revision:item.revision}),{status:409});
  item = await view();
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

test('editing a desktop caption keeps its manifest, image indices, mention spans and metadata', async t => {
  const root = await mkdtemp(join(tmpdir(),'codex-queue-caption-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const prefix = '# Files mentioned by the user:\n\n## 截图.png: /tmp/截图.png\nImage attachment: true\n\n## My request:\n';
  const text = prefix + '图见 @文件', start = Buffer.byteLength(prefix + '图见 ');
  const span = {byteRange:{start,end:start + Buffer.byteLength('@文件')},placeholder:'@文件'};
  const row = {id:'queue-id', clientUserMessageId:'message-id',responsesapiClientMetadata:{source:'desktop'},
    input:[{type:'text',text,text_elements:[span]},{type:'localImage',path:'/tmp/截图.png'},{type:'text',text:'第二段'}]};
  const rpc = {async call(method, params) {
    if (method === 'thread/queue/list') return {data:[row]};
    assert.equal(method,'thread/queue/update');
    assert.equal(params.queuedSubmissionId,row.id);
    assert.ok(!Object.hasOwn(params,'responsesapiClientMetadata'));
    row.input = params.input;
    return {};
  }};
  const queue = queueActions(root);
  const [item] = queue.view([row],{threadId:'thread'});
  assert.deepEqual(item.editParts,['图见 @文件','第二段']);
  assert.equal(item.text,'图见 @文件\n第二段');
  await queue.change(rpc,'thread',item.id,{kind:'edit',revision:item.revision,
    content:[{type:'text',text:'请看图片 @文件'},{type:'text',text:'修改的第二段'}]});
  assert.deepEqual(row.input[1],{type:'localImage',path:'/tmp/截图.png'});
  assert.equal(row.input[0].text,prefix+'请看图片 @文件');
  const {byteRange} = row.input[0].text_elements[0];
  assert.equal(Buffer.from(row.input[0].text).subarray(byteRange.start,byteRange.end).toString(),'@文件');
  assert.equal(row.input[2].text,'修改的第二段');
});
