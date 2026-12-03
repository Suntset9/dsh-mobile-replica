import test from 'node:test';
import assert from 'node:assert/strict';
import { codexQuestions, readableReply } from '../lib/codex/questions.js';
import { activityRow } from '../lib/codex/activity.js';
import { cachedBody } from '../public/offline-history.js';

const session = 'session-codex-example';
const input = {threadId:'example', itemId:'question', turnId:'first', questions:[
  {id:'q',question:'选择？',options:[{label:'乙'}]},
]};
const choice = [{id:'q',selected:['乙']}];
const skip = [{id:'q',selected:[]}];
const cards = () => codexQuestions({resolve:async () => ({native:'example'}), notify:() => {}});

test('desktop asynchronous question records keep their numbered options online and offline', () => {
  const questions = [{title:'选一个项目',options:['甲','乙']}, {title:'还需要补充吗？',options:null}];
  const row = activityRow({type:'agentMessage',id:'call_question',delivery:'async',phase:'commentary',questions});
  const expected = [questions[0],{title:questions[1].title,options:[]}];
  assert.equal(row.persistent,true);
  assert.deepEqual(row.questionRecord,expected);
  const cached = {...row,seq:1,itemId:'call_question',turnId:'turn-1'};
  assert.deepEqual(cachedBody([],[cached],[],true)[0].questionRecord,expected);
  assert.equal(cachedBody([],[cached],[],false)[0].questionRecord,undefined);
});

test('an accepted reply keeps its own question and answer even on a history page without the question card', () => {
  const questions = [
    {questionItemId:'first', question:'Where should we release? <beta>', answer:'GitHub'},
    {questionItemId:'second', question:'Anything else?', answer:''},
  ];
  const envelope = '<send_user_message_question_reply>' + JSON.stringify(questions) + '</send_user_message_question_reply>';
  const native = text => activityRow({type:'userMessage',id:'reply',content:[{type:'text',text}]});
  const expected = questions.map(({questionItemId, ...row}) => ({id:questionItemId,...row}));
  const row = {...native(envelope),seq:20,itemId:'reply',turnId:'turn-2'};
  assert.equal(row.text,'GitHub\n已跳过');
  assert.deepEqual(row.questionAnswers,expected);
  assert.deepEqual(cachedBody([],[row],[],true)[0].questionAnswers,expected);
  assert.equal(cachedBody([],[row],[],false)[0].questionAnswers,undefined);
  const bare = {...row,questionAnswers:undefined}, ranges = [{start:20,end:20}];
  assert.deepEqual(cachedBody([row],[bare],ranges,true)[0].questionAnswers,expected);
  assert.deepEqual(cachedBody([row],[{...bare,questionAnswers:expected.map(({id,answer})=>({id,answer}))}],ranges,true)[0].questionAnswers,expected);
  assert.equal(cachedBody([row],[{...bare,itemId:'other'}],ranges,true)[0].questionAnswers,undefined);
  assert.equal(cachedBody([row],[{...bare,text:'new reply'}],ranges,true)[0].questionAnswers,undefined);
  assert.equal(native('GitHub').questionAnswers,undefined);
  assert.equal(native('A sample: '+envelope).questionAnswers,undefined);
  assert.equal(readableReply(null),null);
});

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

test('desktop async answers bind to the active native turn, share its original card, and survive double clicks and restarts', async t => {
  const {asyncQuestions} = await import('../lib/codex/async-questions.js');
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const root = await mkdtemp(join(tmpdir(),'async-cards-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const original={type:'agentMessage',id:'call_live',questions:[{title:'选择颜色？',options:['红','蓝']}]};
  let turn, sent=[];
  const owner={async call(action,p) {
    if (action==='thread/read' || action==='thread/resume') return {thread:{id:'thread',status:{type:'active'}}};
    if (action==='thread/turns/list') return {data:[turn]};
    assert.equal(action,'turn/steer'); assert.equal(p.expectedTurnId,turn.id);
    sent.push(p); return {turnId:turn.id};
  }};
  const access={root,withOwner:async (s,id,fn)=>fn(owner)};
  const cards=asyncQuestions(access);
  for (const [index,answer] of ['红','自己的回答',''].entries()) {
    turn={id:'turn'+index,status:'inProgress',items:[original]};
    const [card]=await cards.list('s','thread'), id=card.questions[0].id;
    const value=[{id,selected:index===0?[answer]:[],...(index===1?{custom:answer}:{})}];
    const results=await Promise.allSettled([cards.respond('s','thread',card.id,value),cards.respond('s','thread',card.id,value)]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1); assert.equal(sent.length,index+1);
    const text=sent.at(-1).input[0].text;
    assert.equal(readableReply(text),answer || '已跳过');
    assert.deepEqual(activityRow({type:'userMessage',id:'native',content:sent.at(-1).input}).questionAnswers,[{id,question:original.questions[0].title,answer}]);
    assert.deepEqual(await asyncQuestions(access).list('s','thread'),[]);
  }
  turn={id:'other-turn',status:'inProgress',items:[original]};
  const [card]=await cards.list('s','thread');
  turn.items.push({type:'userMessage',content:sent.at(-1).input});
  assert.deepEqual(await cards.list('s','thread'),[]);
  await assert.rejects(cards.respond('s','thread',card.id,[{id:card.questions[0].id,selected:[]}]),{status:409});
  turn.items.pop();turn.status='completed';assert.deepEqual(await cards.list('s','thread'),[]);
  assert.equal(sent.length,3);
});
