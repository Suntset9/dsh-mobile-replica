import { searchDetails } from './search-results.js';
import { commandRow } from './commands.js';
import { readableReply, questionReplies } from './questions.js';
import { codexUserText } from '../../public/codex-message.js';

const toolNames = {
  commandExecution: '运行命令', fileChange: '修改文件', webSearch: '搜索网页', imageView: '查看图片',
  imageGeneration: '生成图片', contextCompaction: '整理上下文', collabAgentToolCall: '协作任务',
};
const actions = { list_projects: '列出项目', list_threads: '列出会话', read_thread: '读取会话' };

// Both paginated desktop entries and live Turn objects report seconds for their
// boundaries and milliseconds for duration. Reading a transcript is not a new start.
export function recordTurnActivity(map, turn, status = turn.status, observedAt) {
  const id = turn.turnId || turn.id;
  if (!id) return;
  const prior = map.get(id);
  const terminal = ['completed','interrupted','failed'].includes(status);
  const start = Number.isFinite(turn.startedAt) ? turn.startedAt * 1000 : prior?.startedAt ?? (!terminal ? observedAt : undefined);
  const end = Number.isFinite(turn.completedAt) ? turn.completedAt * 1000 : prior?.completedAt ?? (terminal ? observedAt : undefined);
  const duration = Number.isFinite(turn.durationMs) && turn.durationMs >= 0 ? turn.durationMs :
    prior?.durationMs ?? (Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined);
  const info = { id, status:terminal ? status : prior?.status || status, startedAt:start, completedAt:end, durationMs:duration };
  map.set(id, info);
  return info;
}

export function publicSummary(parts) {
  return (parts || []).filter(s => typeof s === 'string' && s.trim()).join('\n\n').slice(0, 1200);
}

export function summaryDelta(state, {itemId, summaryIndex, delta}) {
  if (!itemId || typeof delta !== 'string' || !delta) return '';
  if (state.summary?.itemId !== itemId) state.summary = {itemId, index:summaryIndex, text:''};
  const part = state.summary;
  const text = ((part.index !== summaryIndex && part.text ? '\n\n' : '') + delta).slice(0, 1200 - part.text.length);
  part.index = summaryIndex;
  part.text += text;
  return text;
}

// Project only what the desktop presents to the user. Native reasoning content,
// and arbitrary MCP payloads stay private. Command details are scoped to their native thread.
export function activityRow(item, starting = false, thread, turn) {
  if (!item?.id) return;
  if (item.type === 'userMessage') {
    const text = codexUserText(item.content.filter(c => c.type === 'text').map(c => c.text).join('\n'));
    const images = item.content.flatMap((part,index) => part.type === 'image' || part.type === 'localImage' ? [{index}] : []);
    const skills=item.content.filter(p=>p.type==='skill').map(p=>p.name);
    const replies = questionReplies(text);
    if (replies.length && replies.every(row=>typeof row.question==='string')) {
      return {role:'user',text:readableReply(text), questionAnswers:replies.map(({questionItemId,answer})=>({id:questionItemId,answer}))};
    }
    if (text || images.length || skills.length) return { role:'user', text:readableReply(text),...(skills.length?{skills}:{}), ...(images.length ? {images} : {}) };
    return;
  }
  if (item.type === 'agentMessage') {
    if ((item.moderation?.moderated || item.moderation?.display) && item.moderation?.display?.mode !== 'show') return;
    const text = item.text || item.questions?.map(q => q.title).filter(Boolean).join('\n');
    if (text) return { role: 'assistant', text, ...(item.phase === 'commentary' ? { phase: 'commentary' } : {}),
      ...(item.delivery === 'async' || item.questions?.length ? {persistent:true} : {}),
      ...(item.questions?.length ? {questionRecord:item.questions.map(q => ({title:q.title, options:q.options || []}))} : {}) };
    return;
  }
  if (item.type === 'plan') return item.text ? { role: 'assistant', text: item.text, retryable:false } : undefined;
  if (item.type === 'enteredReviewMode') return {role:'tool', name:'开始代码审查', phase:'end'};
  if (item.type === 'exitedReviewMode') return item.review
    ? {role:'assistant', text:item.review, retryable:false}
    : {role:'tool', name:'结束代码审查', phase:'end'};
  if (item.type === 'reasoning') {
    const text = publicSummary(item.summary);
    if (text) return { role: 'thinking', text };
    return;
  }
  if(item.type==='imageGeneration' && !starting && (item.result || item.fileId || item.savedPath) && !item.failure && !['generating','inProgress','failed'].includes(item.status))
    return {role:'image',sender:'assistant',generated:true,turnId:turn,itemId:item.id};
  if(item.type==='subAgentActivity') return {role:'tool',name:'子任务 · '+(item.agentPath || 'Codex'),phase:starting?'start':'end',childActivity:true,brief:String(item.kind?.type || item.kind || '')};
  let name = Object.hasOwn(toolNames, item.type) && toolNames[item.type];
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    name = (Object.hasOwn(actions, item.tool) && actions[item.tool]) || item.appContext?.actionName || item.tool || '调用工具';
    name = name.replace(/\s+/g, ' ').slice(0, 100);
  }
  if (!name) return;
  const isError = ['failed','declined','cancelled','canceled','interrupted'].includes(item.status) || item.success === false;
  return { role: 'tool', name, phase: (starting || item.status === 'inProgress') ? 'start' : 'end',
    ...(isError ? {isError:true} : {}), ...(item.type==='webSearch' ? {search:searchDetails(item)} : {}),
    ...(item.type==='collabAgentToolCall' ? {childActivity:true,brief:Object.values(item.agentsStates || {}).map(s=>String(s?.message || s?.status || '')).join('\n').slice(0,2400)} : {}), ...(name === '运行命令' && thread && turn ? commandRow(thread,turn,item) : {}) };
}
