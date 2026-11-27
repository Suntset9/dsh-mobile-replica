import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { withPhoneHost, until } from './phone-host-fixture.js';
import { HistoryWindow } from '../public/history.js';

await withPhoneHost(async ({ client, a, b, registry, model }) => {
  const projects = await client.workspaces();
  assert.equal(projects.items.find(p => p.path === b).name, '项目 B');
  const chat = await client.newSession(b);
  const owner = JSON.parse(await readFile(registry));
  assert.ok(owner.tables.workspaces.beta.sessionIds.includes(chat.id));
  assert.ok(!owner.tables.workspaces.alpha.sessionIds.includes(chat.id));
  const payload = Buffer.alloc(300000, 0x61);
  await client.upload('selected.txt', payload, { workspace: b, destPath: '.' });
  assert.deepEqual(await readFile(join(b, 'selected.txt')), payload);
  await assert.rejects(stat(join(a, 'selected.txt')), { code: 'ENOENT' });
  assert.ok((await client.listDir('.', b)).entries.some(f => f.name === 'selected.txt'));
  console.log('PASS 工作区登记、分片落盘和目录引用');
  const session = chat.id;
  const abort = new AbortController();
  const frames = [];
  const reader = (async () => {
    try { for await (const frame of client.events(session, abort.signal)) frames.push(frame); }
    catch (error) { if (!abort.signal.aborted) throw error; }
  })();
  const send = (text, mode) => client.send(session, text, crypto.randomUUID(), [], undefined, mode);
  const waitText = text => until(() => frames.some(f => f.role === 'user' && f.text === text), text);
  const waitQuestion = () => until(async () => (await client.questions(session)).items[0], '宿主提问');
  const lastQueue = () => frames.findLast(f => f.type === 'queue')?.items || [];
  try {
    await until(() => frames.length, '初次订阅');
    await client.questions(session);
    await send('fixture-ask');
    const card = await waitQuestion();
    assert.deepEqual(card.questions.map(q => q.id), ['color', 'parts', 'notes']);
    await send('可编辑的排队消息');
    const item = await until(() => lastQueue().find(i => i.text === '可编辑的排队消息'), '排队条目与宿主编号');
    const reconnect = new AbortController();
    try {
      const again = client.events(session, reconnect.signal);
      const restored = (await again.next()).value;
      assert.ok(restored.queue.some(q => q.id === item.id && q.target === 'next-turn'));
      reconnect.abort(); await again.return();
    } finally { reconnect.abort(); }
    await client.queue(session, item.id, { kind: 'edit', content: [{ type: 'text', text: '由排队转为插话' }] });
    await client.queue(session, item.id, 'steer');
    await until(() => lastQueue().some(i => i.text === '由排队转为插话' && i.target === 'next-step'), '队列转为当前轮次');
    await send('直接插话', 'steer');
    await until(() => lastQueue().some(i => i.target === 'next-step' && i.text === '直接插话'), '直接插话');
    await send('要撤回');
    const removed = await until(() => lastQueue().find(i => i.text === '要撤回'), '准备撤回');
    await client.queue(session, removed.id, 'remove');
    await send('下一轮再处理');
    const answers = [{ id: 'color', selected: ['蓝'] }, { id: 'parts', selected: ['甲', '乙'] }, { id: 'notes', selected: [], custom: '真机流程备注' }];
    await assert.rejects(client.answer('other', card.id, answers), { status: 409 });
    assert.equal((await client.answer(session, card.id, answers)).accepted, true);
    await assert.rejects(client.answer(session, card.id, answers), { status: 409 });
    await waitText('直接插话'); await waitText('下一轮再处理');
    const history = () => client.messages(session, { limit: 80 });
    await until(async () => !(await history()).busy, '队列处理完成');
    const firstPage = await history();
    const users = firstPage.messages.filter(r => r.role === 'user').map(r => r.text);
    assert.deepEqual(users, ['fixture-ask', '由排队转为插话', '直接插话', '下一轮再处理']);
    assert.ok(model.prompts.some(p => JSON.stringify(p).includes('真机流程备注')));
    assert.ok(frames.some((frame, i) => frame.type === 'working' && !frame.busy &&
      i > frames.findIndex(f => f.text === '直接插话') && i < frames.findIndex(f => f.text === '下一轮再处理')));
    console.log('PASS 多题回传、插话、排队编辑与撤回，下一轮按序处理');
    await client.call('command/run', { session, line: '/plan' });
    for (const approve of [false, true]) {
      await send('fixture-review');
      const review = await waitQuestion();
      const q = review.questions[0];
      assert.equal(q.intent.kind, 'plan-review'); assert.match(q.detail, /手机验收计划/);
      const selected = approve ? q.intent.approve : q.options.find(o => o.label !== q.intent.approve).label;
      await client.answer(session, review.id, [{ id: q.id, selected: [selected], ...(approve ? {} : { custom: '增加回归测试' }) }]);
      await until(async () => !(await history()).busy, '评审结束');
    }
    assert.ok(model.prompts.some(p => JSON.stringify(p).includes('增加回归测试')));
    assert.ok((await history()).messages.some(r => r.role === 'tool' && r.phase === 'end' && !r.isError && r.brief?.match(/approved/i)));
    console.log('PASS 原生计划评审提交修改意见并批准');
    const recent = await client.messages(session, { limit: 2 });
    const window = new HistoryWindow();
    window.addPage(recent);
    let pages = 1;
    while (window.older) {
      const position = window.older;
      const page = await client.messages(session, { limit: 2, ...position });
      window.addPage(page, position.beforeSeq);
      assert.ok(++pages < 50);
    }
    const all = await history();
    assert.ok(pages > 2);
    assert.deepEqual(window.rows, all.messages);
    const cutoff = window.rows.find(r => r.text === '由排队转为插话');
    const fork = await client.fork(session, cutoff.seq);
    const child = await client.messages(fork.session);
    assert.deepEqual(child.messages.filter(r => r.role === 'user').map(r => r.text), ['fixture-ask', '由排队转为插话']);
    assert.ok((await history()).messages.some(r => r.text === '下一轮再处理'));
    console.log('PASS ' + pages + ' 页完整历史、指定消息分支及原会话保留');
  } finally { abort.abort(); await reader; }
});
