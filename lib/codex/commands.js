import { HttpError } from '../store.js';
import { commandPreview } from '../../public/codex-command.js';

const limit = 48 * 1024;
const gap = '\n… 已省略中间部分 …\n';

function clipped(text, size) {
  if (text.length <= size) return text;
  const head = Math.floor((size - gap.length) / 2);
  return text.slice(0,head) + gap + text.slice(head + gap.length - size);
}

function callId(thread, turn, item) {
  return 'cmd.' + Buffer.from(JSON.stringify([thread,turn,item])).toString('base64url');
}

export function commandRow(thread, turn, item) {
  const status = Number.isInteger(item.exitCode) ? '退出码 ' + item.exitCode : '';
  const action = item.commandActions?.length === 1 && item.commandActions[0];
  const target = action && (action.name || action.query || action.path);
  const kind = action && ['read','listFiles','search'].includes(action.type) ? action.type : 'command';
  const preview = commandPreview(action?.command || item.command).replace(/\r?\n/g,' ').trim();
  return {callId:callId(thread,turn,item.id),
    ...(preview ? {commandPreview:preview.length > 512 ? preview.slice(0,511) + '…' : preview} : {}),
    commandKind:kind, commandLabel:clipped(kind==='command' ? item.command || '' : String(target || ''),240),
    brief:[clipped(item.command || '',512), clipped(item.aggregatedOutput || '',1600), status].filter(Boolean).join('\n')};
}

// Keep a bounded window of observed output. Completed commands can also be read
// later from the native thread store, including after the gateway restarts.
export function commandDetails(rpc) {
  const recent = new Map();
  function update(thread, turn, item) {
    const id = callId(thread, turn, item.id);
    const prev = recent.get(id);
    if (prev && prev.status !== 'inProgress' && item.status === 'inProgress') return prev;
    const output = item.aggregatedOutput || prev?.aggregatedOutput || '';
    const entry = {thread,id:item.id,type:'commandExecution',command:clipped(item.command || prev?.command || '',8192),
      cwd:clipped(item.cwd || prev?.cwd || '',4096),status:item.status,exitCode:item.exitCode,
      commandActions:item.commandActions?.length ? item.commandActions : prev?.commandActions,
      durationMs:item.durationMs, startedAtMs:item.startedAtMs || prev?.startedAtMs,
      aggregatedOutput:clipped(output,limit), truncated:output.length > limit || (item.aggregatedOutput == null && !!prev?.truncated)};
    recent.delete(id);
    recent.set(id,entry);
    if (recent.size > 96) recent.delete(recent.keys().next().value);
    return entry;
  }
  function delta(thread, turn, item, text) {
    if (!thread || !turn || !item || typeof text !== 'string' || !text) return;
    // A phone joining a running command may receive output before its metadata.
    const entry = recent.get(callId(thread,turn,item)) || update(thread,turn,{id:item,status:'inProgress'});
    if (entry.status !== 'inProgress') return;
    const output = entry.aggregatedOutput + text;
    entry.truncated ||= output.length > limit;
    entry.aggregatedOutput = clipped(output,limit);
    return entry;
  }
  async function read(thread, id) {
    if (typeof id !== 'string' || !/^cmd\.[\w-]{1,2048}$/.test(id)) throw new HttpError(400,'无效的命令编号');
    let keys;
    try { keys = JSON.parse(Buffer.from(id.slice(4),'base64url').toString()); } catch { /* invalid handle */ }
    if (!Array.isArray(keys) || keys.length !== 3 || keys.some(k => typeof k !== 'string' || !k))
      throw new HttpError(400,'无效的命令编号');
    if (keys[0] !== thread || callId(...keys) !== id) throw new HttpError(404,'这个会话没有这条命令');
    const [,turnId,itemId] = keys;
    let item = recent.get(id);
    if (!item) {
      try {
        const result = await rpc.call('thread/items/read', {threadId:thread,turnId,itemIds:[itemId]});
        item = result.data.find(row => row.turnId === turnId && row.item.id === itemId)?.item;
      } catch (error) {
        if (error.rpcCode !== -32601 && !/not supported|legacy/i.test(error.message)) throw error;
        const result = await rpc.call('thread/read',{threadId:thread,includeTurns:true});
        item = result.thread.turns.find(t => t.id === turnId)?.items.find(i => i.id === itemId);
      }
    }
    if (item?.type !== 'commandExecution') throw new HttpError(404,'这个会话没有这条命令');
    const running = item.status === 'inProgress';
    const args = [item.command, item.cwd && '工作目录  ' + item.cwd, running && '运行中',
      Number.isInteger(item.exitCode) && '退出码  ' + item.exitCode,
      Number.isFinite(item.durationMs) && '耗时  ' + (item.durationMs / 1000).toFixed(2) + ' 秒'].filter(Boolean).join('\n');
    const output = item.aggregatedOutput || '';
    return {name:'运行命令', args:clipped(args,16000), output:clipped(output,limit), running,
      error:!running && (item.status !== 'completed' || !!item.exitCode),
      truncated:!!item.truncated || output.length > limit || args.length > 16000};
  }
  function forget(thread) {
    for (const [key, value] of recent) {
      if (value.status === 'inProgress' && (!thread || value.thread === thread))
        recent.delete(key);
    }
  }
  return {update, delta, read, forget};
}
