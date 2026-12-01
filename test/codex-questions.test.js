import test from 'node:test';
import assert from 'node:assert/strict';
import { codexQuestions, readableReply } from '../lib/codex/questions.js';

const session = 'session-codex-example';
const input = {threadId:'example', itemId:'question', turnId:'first', questions:[
  {id:'q',question:'选择？',options:[{label:'乙'}]},
]};
const choice = [{id:'q',selected:['乙']}];
const skip = [{id:'q',selected:[]}];
const cards = () => codexQuestions({resolve:async () => ({native:'example'}), notify:() => {}});

test('a historical async question never accepts a late submit or skip as a new chat message', async () => {
  const view = cards();
  assert.deepEqual(await view.list(session), []);
  for (const answer of [choice, skip]) {
    await assert.rejects(view.respond(session, 'async/call_fixture', answer), {status:409});
  }
  const old = value => '<send_user_message_question_reply>' + JSON.stringify([{questionItemId:'q',answer:value}]) + '</send_user_message_question_reply>';
  assert.equal(readableReply(old('乙')), '乙');
  assert.equal(readableReply(old('')), '已跳过');
  assert.equal(readableReply('普通问题'), '普通问题');
});

test('live native questions expire on resolve, replacement turn, completion and disconnect, even if item ids repeat', async () => {
  const view = cards();
  const stale = [];
  for (const expire of [() => view.resolved(1), () => view.start(session,'next'), () => view.end(session,'first'), () => view.clear()]) {
    view.hold(session,input,() => assert.fail('expired request received an answer'),1);
    stale.push((await view.list(session))[0].id);
    expire();
    assert.deepEqual(await view.list(session),[]);
  }
  const sent = [];
  view.hold(session,input,result => sent.push(result),1);
  for (const id of stale) await assert.rejects(view.respond(session,id,skip),{status:409});
  const [active] = await view.list(session);
  assert.deepEqual(active.questions[0].options,[{label:'乙'}]);
  await assert.rejects(view.respond('another session',active.id,choice),{status:409});
  await assert.rejects(view.respond(session,active.id,[{id:'q',selected:['丙']}]),{status:400});
  const attempts = await Promise.allSettled([view.respond(session,active.id,choice),view.respond(session,active.id,skip)]);
  assert.equal(attempts[0].status,'fulfilled');
  assert.equal(attempts[1].reason.status,409);
  assert.deepEqual(sent,[{answers:{q:{answers:['乙']}}}]);
  assert.deepEqual(await view.list(session),[]);
});
