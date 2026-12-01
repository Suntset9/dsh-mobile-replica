import { commandRow } from './commands.js';
import { readableReply } from './questions.js';
import { codexUserText } from '../../public/codex-message.js';

const toolNames = {
  commandExecution: '运行命令', fileChange: '修改文件', webSearch: '搜索网页', imageView: '查看图片',
  imageGeneration: '生成图片', contextCompaction: '整理上下文', collabAgentToolCall: '协作任务',
};
const actions = { list_projects: '列出项目', list_threads: '列出会话', read_thread: '读取会话' };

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
    if (text || images.length) return { role:'user', text:readableReply(text), ...(images.length ? {images} : {}) };
    return;
  }
  if (item.type === 'agentMessage') {
    if ((item.moderation?.moderated || item.moderation?.display) && item.moderation?.display?.mode !== 'show') return;
    const text = item.text || item.questions?.map(q => q.title).filter(Boolean).join('\n');
    if (text) return { role: 'assistant', text, ...(item.phase === 'commentary' ? { phase: 'commentary' } : {}) };
    return;
  }
  if (item.type === 'plan') return item.text ? { role: 'assistant', text: item.text } : undefined;
  if (item.type === 'enteredReviewMode') return {role:'tool', name:'开始代码审查', phase:'end'};
  if (item.type === 'exitedReviewMode') return item.review
    ? {role:'assistant', text:item.review}
    : {role:'tool', name:'结束代码审查', phase:'end'};
  if (item.type === 'reasoning') {
    const text = publicSummary(item.summary);
    if (text) return { role: 'thinking', text };
    return;
  }
  let name = Object.hasOwn(toolNames, item.type) && toolNames[item.type];
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    name = (Object.hasOwn(actions, item.tool) && actions[item.tool]) || item.appContext?.actionName || item.tool || '调用工具';
    name = name.replace(/\s+/g, ' ').slice(0, 100);
  }
  if (!name) return;
  const isError = ['failed','declined','cancelled','canceled','interrupted'].includes(item.status) || item.success === false;
  return { role: 'tool', name, phase: (starting || item.status === 'inProgress') ? 'start' : 'end',
    ...(isError ? {isError:true} : {}), ...(name === '运行命令' && thread && turn ? commandRow(thread,turn,item) : {}) };
}
