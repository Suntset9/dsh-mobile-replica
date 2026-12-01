// Isolated DSH end-to-end fixture. It implements the streaming Messages transport on loopback.
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export async function localModel(respond) {
  const prompts = [], selections=[];
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method !== 'POST' || !path.endsWith('/messages')) { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    prompts.push(body.messages); selections.push({model:body.model,thinking:body.thinking,output:body.output_config});
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = event => res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    frame({ type: 'message_start', message: { id: 'test', role: 'assistant', model: body.model, usage: { input_tokens: 1, output_tokens: 0 } } });
    const reply = respond ? await respond(body) : null;
    const index = reply?.thinking ? 1 : 0;
    if (reply?.thinking) {
      frame({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}});
      frame({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:reply.thinking}});
      frame({type:'content_block_stop',index:0});
    }
    if (reply?.tool) {
      frame({ type: 'content_block_start', index,
        content_block: { type: 'tool_use', id: 'call_' + crypto.randomUUID(), name: reply.tool, input: {} } });
      frame({ type: 'content_block_delta', index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.args) } });
    } else {
      frame({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      const parts = reply?.chunks || (reply ? [reply.text] : ['本地联调', '已收到消息。']);
      for await (const text of parts) {
        if (!reply) await delay(100);
        frame({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
      }
    }
    frame({ type: 'content_block_stop', index });
    frame({ type: 'message_delta', delta: { stop_reason: reply?.tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 8 } });
    frame({ type: 'message_stop' });
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: 'http://127.0.0.1:' + server.address().port, prompts, selections };
}
