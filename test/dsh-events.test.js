import test from 'node:test';
import assert from 'node:assert/strict';
import { dshAdapter, eventView } from '../lib/dsh.js';

test('助手消息拆成 思考 / 正文 / 工具调用 三部分', () => {
  const view = eventView({ type: 'assistant/message', seq: 12, data: { message: { content: [
    { type: 'reasoning', text: '先看看目录结构' },
    { type: 'text', text: '我来查一下' },
    { type: 'tool-call', id: 'call-1', name: 'bash', arguments: { command: 'ls -la' } },
  ] } } });
  assert.equal(view.type, 'message');
  assert.deepEqual(view.items.map(i => i.role), ['thinking', 'assistant', 'tool']);
  assert.equal(view.items[1].text, '我来查一下');
  assert.equal(view.items[2].name, 'bash');
  assert.match(view.items[2].brief, /ls -la/);
  assert.equal(view.items[2].callId, 'call-1');
});

test('工具结果带失败标记与输出摘要，超长截断', () => {
  const long = 'x'.repeat(900);
  const view = eventView({ type: 'tool/result', seq: 13, data: {
    error: { code: 'E_TOOL' },
    message: { content: [{ type: 'text', text: long }], source: { callId: 'call-1', name: 'bash' } },
  } });
  const item = view.items[0];
  assert.equal(item.role, 'tool');
  assert.equal(item.phase, 'end');
  assert.equal(item.isError, true);
  assert.equal(item.callId, 'call-1');
  assert.ok(item.brief.length <= 401, '输出摘要要截断: ' + item.brief.length);
});

test('没有可见内容的消息不下发', () => {
  assert.equal(eventView({ type: 'assistant/message', seq: 1, data: { message: { content: [] } } }), null);
});

// 真实会话里的图片块长这样：content:[{type:'image', attachment:{attachmentId,mediaType,width,height}}]。
// 老实现只认扁平的 part.attachmentId，桌面会话里的图一张都读不出来（手机上就是看不见图）。
test('图片块用嵌套 attachment 形状也能读出来', () => {
  const view = eventView({ type: 'user/message', seq: 8, data: {
    content: [
      { type: 'image', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', width: 2002, height: 748 } },
      { type: 'text', text: '看下这个问题' },
    ],
    source: { kind: 'user' },
  } });
  assert.equal(view.type, 'message');
  const image = view.items.find(item => item.role === 'image');
  assert.ok(image, '应当解析出图片条目');
  assert.equal(image.attachmentId, 'sha256:' + 'a'.repeat(64));
  assert.equal(image.mediaType, 'image/png');
  assert.equal(image.width, 2002);
  assert.equal(image.height, 748);
});

test('重新打开和向前翻页时，纯图片和一条消息中的多张图片都保留', async () => {
  const first = 'sha256:' + 'a'.repeat(64);
  const second = 'sha256:' + 'b'.repeat(64);
  const image = attachmentId => ({ type: 'image', attachment: { attachmentId, mediaType: 'image/png' } });
  const userMessage = (seq, content) => ({ event: { type: 'user/message', seq, data: { source: { kind: 'user' }, content } } });
  const snapshot = { type: 'snapshot', cursor: 9, records: [
    userMessage(6, [image(first)]),
    userMessage(7, [{ type: 'text', text: '两张截图' }, image(second), image(first)]),
    { event: { type: 'turn/end', seq: 9, data: {} } },
  ] };
  const adapter = dshAdapter({
    connection: { browserPeer: {} },
    typertGateway: { async *stream() { yield snapshot; } },
  });
  const page = await adapter.history('test');
  const events = adapter.events('test');
  const { value: reopened } = await events.next();
  await events.return();
  assert.deepEqual(page.messages.map(m => [m.seq, m.attachmentId || m.text]), [
    [6, first], [7, '两张截图'], [7, second], [7, first],
  ]);
  assert.deepEqual(reopened.messages, page.messages);
  assert.equal(page.busy, false);
  assert.equal(reopened.cursor, page.cursor);
});
