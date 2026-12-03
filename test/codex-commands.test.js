import test from 'node:test';
import assert from 'node:assert/strict';
import { commandDetails, commandRow } from '../lib/codex/commands.js';

test('command output stays bounded across chunks and the final native result replaces the preview',async () => {
  const api = commandDetails({call:() => assert.fail('live output does not need hydration')});
  const t = 'thread', turn = 'turn';
  const item = {type:'commandExecution',id:'x',command:'echo example',cwd:'/project',status:'inProgress'};
  const {callId} = commandRow(t,turn,item);
  api.update(t,turn,item);
  api.delta(t,turn,'x','HEAD'+'a'.repeat(65536));
  api.delta(t,turn,'x','TAIL');
  const live = await api.read(t,callId);
  assert.ok(live.running && live.truncated && live.output.length <= 48*1024);
  assert.match(live.output,/^HEAD.*已省略.*TAIL$/s);
  api.update(t,turn,{...item,status:'failed',exitCode:12,durationMs:390,aggregatedOutput:'stderr text'});
  api.update(t,turn,item);
  assert.equal(api.delta(t,turn,'x','stale'),undefined);
  const final = await api.read(t,callId);
  assert.deepEqual([final.output,final.running,final.error,final.truncated],['stderr text',false,true,false]);
  assert.match(final.args,/退出码  12/);
  await assert.rejects(api.read('other',callId),{status:404});
});

test('cold command details are read from the exact native thread and turn and never execute a tool',async () => {
  const item={type:'commandExecution',id:'repeat',command:'pwd',cwd:'/work',status:'completed',exitCode:0,aggregatedOutput:'/work'};
  const otherTurn={id:'different',items:[{...item,aggregatedOutput:'different output'}]};
  const handle=commandRow('thread','turn',item).callId;
  for (const legacy of [false,true]) {
    const calls=[];
    const api=commandDetails({async call(method,params){
      calls.push(method);
      assert.equal(params.threadId,'thread');
      if (method==='thread/items/read') {
        assert.deepEqual(params,{threadId:'thread',turnId:'turn',itemIds:['repeat']});
        if (legacy) throw Object.assign(Error('not supported'),{rpcCode:-32601});
        return {data:[{turnId:'different',item:otherTurn.items[0]},{turnId:'turn',item}]};
      }
      assert.equal(method,'thread/read');
      return {thread:{turns:[otherTurn,{id:'turn',items:[item]}]}};
    }});
    assert.equal((await api.read('thread',handle)).output,'/work');
    assert.equal(calls.length,legacy ? 2 : 1);
    await assert.rejects(api.read('thread','bad'),{status:400});
  }
});
