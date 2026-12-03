import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { deliverQueued } from '../public/outbox.js';

// This runs against the encrypted production mobile API, an installed plugin and
// a private Codex profile. All mutations are confined to the test's temporary root.
export async function checkCodexCapabilities(phone, { root, cwd, chat, signal, setReviewOutput }) {
  const call = (action, data = {}) => phone.call(action, { session: chat.id, ...data });
  const waitUntil = async (test) => {
    for (;;) {
      const value = await test();
      if (value) return value;
      await delay(150, undefined, { signal });
    }
  };
  const query = '手机测试';
  const page = await call('session/search', { query });
  assert.ok(page.items.some((hit) => hit.sessionId === chat.id));
  const matches = await call('codex/occurrences', { query });
  assert.ok(matches.items.length);
  const match = matches.items[0];
  assert.equal((await call('codex/item', match)).text, query);
  const fork = await phone.fork(chat.id, undefined, match.turnId);
  const forkHistory = await phone.messages(fork.session);
  assert.deepEqual(
    forkHistory.messages.filter((row) => row.role === 'user').map((row) => row.text),
    [query]
  );
  assert.ok((await phone.messages(chat.id)).messages.filter((row) => row.role === 'user').length > 1);
  console.log('Encrypted search, native occurrence location and fork through a completed turn passed.');

  const contents = 'capability file reference';
  await writeFile(join(cwd, 'phone-reference.txt'), contents);
  assert.ok((await call('references/search', { workspace: cwd, query: 'phone-reference' })).files.length);
  assert.ok((await phone.listDir('.', cwd)).entries.some((e) => e.name === 'phone-reference.txt'));
  assert.equal(
    Buffer.from((await phone.readFile('phone-reference.txt', { workspace: cwd })).data, 'base64').toString(),
    contents
  );
  await assert.rejects(phone.readFile('../profile/config.toml', { workspace: cwd }), { status: 403 });
  const projectPath = join(root, 'editable-project');
  await mkdir(projectPath);
  const registered = await call('workspace/register', { path: projectPath });
  const projectId = registered.workspace.workspaceId;
  assert.equal((await call('workspace/register', { path: projectPath })).created, false);
  await call('workspace/rename', { workspaceId: projectId, title: '手机编辑的项目' });
  const sub = await call('workspace/create-directory', { path: projectPath, name: 'second' });
  const subPath = join(projectPath, 'second');
  assert.ok(sub);
  await call('codex/project-roots', { workspaceId: projectId, roots: [projectPath, subPath] });
  const projects = (await phone.workspaces()).items.filter((w) => w.nativeProject);
  assert.deepEqual(projects.find((p) => p.id === projectId).roots, [projectPath, subPath]);
  assert.equal(projects.find((p) => p.id === projectId).name, '手机编辑的项目');
  await call('workspace/reorder', {
    workspaceId: projectId,
    before: projects.find((p) => p.id !== projectId)?.id || (await call('workspace/register',{path:cwd})).workspace.workspaceId,
  });
  console.log(
    'Registered, renamed and reordered native projects, added roots, browsed and read scoped project files.'
  );

  const photo =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3eQAAAAASUVORK5CYII=';
  await phone.send(chat.id, '原生图片回环', crypto.randomUUID(), [{ mediaType: 'image/png', data: photo }]);
  const image = await waitUntil(async () => {
    const page = await phone.messages(chat.id);
    return !page.busy && page.messages.find((r) => r.text === '原生图片回环' && r.images?.length);
  });
  const result = await call('codex/image', {
    turnId: image.turnId,
    itemId: image.itemId,
    index: image.images[0].index,
  });
  assert.equal(result.mediaType, 'image/png');
  assert.equal(result.data, photo);
  const sec = await call('codex/section',{kind:'create',name:'手机自定义组'});
  const sid=sec.section.id;
  await call('codex/section',{kind:'rename',sectionId:sid,name:'验收组'});
  await call('codex/section',{kind:'move',sectionId:sid});
  assert.ok((await call('codex/sections')).items.some(s=>s.id===sid && s.name==='验收组'));
  assert.equal((await call('sessions')).chats.find(c=>c.id===chat.id)?.section.id,sid);
  assert.ok((await call('codex/read-state',{read:false})).readState.firstUnread);
  assert.equal((await call('sessions')).chats.find(c=>c.id===chat.id).nativeUnread,true);
  await call('session/read',{at:Date.now()});
  assert.equal((await call('sessions')).chats.find(c=>c.id===chat.id).nativeUnread,false);
  await call('codex/section',{kind:'move',sectionId:null});
  await call('codex/section',{kind:'delete',sectionId:sid});
  assert.ok(Array.isArray((await call('codex/terminals')).items));
  await assert.rejects(call('codex/terminate',{processId:'missing',itemId:'missing'}),{status:409});
  await assert.rejects(call('codex/child',{child:crypto.randomUUID(),relation:'agent'}),{status:404});
  const edit={kind:'fork',requestId:crypto.randomUUID(),turnId:image.turnId,itemId:image.itemId};
  const beforePreview=(await call('sessions')).chats.map(c=>c.id).sort();
  const preview=await call('codex/history-draft',edit);
  assert.equal(preview.text,'原生图片回环');
  assert.equal(preview.attachments.length,1);
  assert.deepEqual((await call('sessions')).chats.map(c=>c.id).sort(),beforePreview);
  const edited=await call('codex/history-edit',edit);
  assert.equal((await call('codex/history-edit',edit)).session,edited.session);
  assert.equal(edited.text,'原生图片回环');
  assert.equal(edited.attachments.length,1);
  assert.ok(!(await phone.messages(edited.session)).messages.some(m=>m.turnId===image.turnId));
  await phone.send(edited.session,'分支图片',edited.id,[],undefined,'queue',{id:edited.id,omit:[]});
  const editedMessage=await waitUntil(async()=>{const p=await phone.messages(edited.session);return !p.busy && p.messages.find(m=>m.text==='分支图片');});
  assert.ok(editedMessage.images.length);
  const answer=(await phone.messages(edited.session)).messages.find(m=>m.turnId===editedMessage.turnId && m.role==='assistant' && m.phase!=='commentary');
  assert.ok(answer?.itemId);
  const requestId=crypto.randomUUID();
  const retry={session:edited.session,messageId:requestId,history:{kind:'fork',turnId:answer.turnId,itemId:answer.itemId},
    queueDraft:{id:requestId,omit:[]},text:'分支图片',images:[],mode:'queue',attempts:1};
  const first=await deliverQueued(phone,retry);
  const repeated=await deliverQueued(phone,{...retry,attempts:2});
  assert.equal(repeated.historySession,first.historySession);
  const retried=await waitUntil(async()=>{const p=await phone.messages(first.historySession);return !p.busy && p.messages.some(m=>m.role==='assistant') && p;});
  const inputs=retried.messages.filter(m=>m.text==='分支图片');
  assert.equal(inputs.length,1);assert.equal(inputs[0].images.length,1);
  assert.deepEqual(await call('codex/history-edit',{...edit,targetOnly:true}),{session:edited.session});
  await assert.rejects(call('codex/history-edit',{session:edited.session,kind:'revert',requestId:crypto.randomUUID(),turnId:editedMessage.turnId,itemId:editedMessage.itemId,expectedLastTurnId:'stale'}),{status:409});
  const reverted=await call('codex/history-edit',{session:edited.session,kind:'revert',requestId:crypto.randomUUID(),turnId:editedMessage.turnId,itemId:editedMessage.itemId});
  assert.equal(reverted.session,edited.session);
  assert.ok(!(await phone.messages(edited.session)).messages.some(m=>m.text==='分支图片'));
  assert.ok((await phone.messages(chat.id)).messages.some(m=>m.turnId===image.turnId));
  const skills=await call('codex/skills');
  const fixtureSkill=skills.items.find(s=>s.name==='mobile-fixture');
  assert.ok(fixtureSkill);
  await phone.send(chat.id,'带技能的消息',crypto.randomUUID(),[],undefined,'queue',undefined,[fixtureSkill.key]);
  await waitUntil(async()=>{const p=await phone.messages(chat.id);return !p.busy && p.messages.some(m=>m.text==='带技能的消息' && m.skills?.includes('mobile-fixture'));});
  await assert.rejects(phone.send(chat.id,'无效技能',crypto.randomUUID(),[],undefined,'queue',undefined,['1'.repeat(64)]),{status:409});
  console.log('Native section CRUD, desktop read state, terminal and child scope, history fork/revert and photo draft verified.');
  const progress = await call('codex/progress');
  assert.ok(Array.isArray(progress.turns));
  await call('codex/mode', { mode: 'plan' });
  await call('codex/mode', { mode: 'default' });
  const objective = '回环测试目标';
  await call('goal/create', { objective, tokenBudget: 10000 });
  assert.equal((await call('goal/get')).goal.objective, objective);
  await call('goal/pause');
  assert.equal((await call('goal/get')).goal.status, 'paused');
  await call('goal/resume');
  await call('goal/edit', { objective: objective + '二' });
  await call('goal/complete');
  await call('goal/clear');
  assert.equal((await call('goal/get')).goal, null);
  console.log(
    'Native image bytes, progress, collaboration modes and goal lifecycle verified through the phone gateway.'
  );
  const git = (...args) => promisify(execFile)('git',args,{cwd});
  const path = join(cwd,'shipping.js');
  await git('init','--quiet');
  await writeFile(path,'export const shipping = count => count * 2;\n');
  await git('add','shipping.js');
  await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Base shipping rate');
  await writeFile(path,'export const shipping = count => count * 3;\n');
  const finding = '[P2] 运费倍率从二改成三';
  setReviewOutput(JSON.stringify({
    findings:[{title:finding,body:'每件运费比约定的价格高了一半。',confidence_score:1,priority:2,
      code_location:{absolute_file_path:path,line_range:{start:1,end:1}}}],
    overall_correctness:'patch is incorrect',overall_explanation:'运费应为件数的两倍。',overall_confidence_score:1,
  }));
  try {
    const review = await call('codex/review');
    assert.ok(review.reviewThreadId && review.turn.id);
    await waitUntil(async () => (await phone.messages(chat.id)).messages.some(
      m => m.turnId === review.turn.id && m.role === 'assistant' && m.text?.includes(finding)
    ));
  } finally { setReviewOutput(undefined); }
  await call('codex/compact');
  await waitUntil(async () =>
    (await phone.messages(chat.id)).messages.some((m) => m.name === '整理上下文' && m.phase === 'end')
  );
  console.log('Native inline review and context compaction completed in the same mobile chat.');
}
