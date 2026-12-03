// Desktop async questions are typed agent messages. The desktop answers them by
// steering the active turn with a question-linked reply. A completed turn cannot take a reply.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { HttpError, readStoredJson, saveStoredJson } from '../store.js';
import { questionReplies } from './questions.js';

const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
function messageId(cardId) {
  const hex=cardId.slice(6,38);
  return [hex.slice(0,8),hex.slice(8,12),'4'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20)].join('-');
}
const gone = () => new HttpError(409, '这道提问已结束或已在另一端回答');

export function asyncCards(thread, turn) {
  if (!turn || turn.status !== 'inProgress') return [];
  const cards = [], answered = new Set();
  for (const item of turn.items || []) {
    if (item.type === 'userMessage' || (item.type === 'steeringUserMessage' && (item.status === 'accepted' || item.steerAcknowledged))) {
      const text = (item.content || item.input || []).filter(p => p.type === 'text').map(p => p.text).join('\n');
      for (const row of questionReplies(text)) answered.add(row.questionItemId);
    } else if (item.type === 'agentMessage' && !item.moderation?.moderated && item.id && Array.isArray(item.questions)) {
      for (const [i,q] of item.questions.entries()) {
        if (!q?.title || typeof q.title !== 'string' || (q.options != null && (!Array.isArray(q.options) || !q.options.every(o=>typeof o === 'string')))) continue;
        const key = JSON.stringify(['request_user_input_async', item.id, i]);
        cards.push({id:'async/'+digest([thread,turn.id,key]), itemId:item.id,
          questions:[{id:key,question:q.title,options:(q.options || []).map(label=>({label})),intent:{kind:'codex-async'}}]});
      }
    }
  }
  return cards.filter(card=>!answered.has(card.questions[0].id));
}

async function latest(owner, threadId) {
  const {thread} = await owner.call('thread/read', {threadId,includeTurns:false});
  if (thread.id !== threadId || thread.status?.type !== 'active') return;
  if (thread.historyMode === 'legacy') return (await owner.call('thread/read',{threadId,includeTurns:true})).thread.turns.at(-1);
  const {data} = await owner.call('thread/turns/list',{threadId,sortDirection:'desc',limit:1,itemsView:'full'});
  return data[0];
}

export function asyncQuestions({root, withOwner}) {
  const file = join(root,'async-question-receipts.json');
  const receipts = new Map(Object.entries(readStoredJson(file) || {}));
  const claimed = new Set();
  function remember(thread,turn,id) {
    const previous = receipts.get(thread);
    const ids = previous?.turn === turn ? previous.ids : [];
    const next = {turn, ids:[...ids,id]};
    receipts.set(thread,next);
    try { saveStoredJson(file,Object.fromEntries(receipts)); }
    catch (error) { if (previous) receipts.set(thread,previous); else receipts.delete(thread); throw error; }
  }
  const sent = (thread,card) => receipts.get(thread)?.ids.includes(card.id);
  return {
    async list(session,thread) {
      return await withOwner(session,thread,async owner => asyncCards(thread, await latest(owner,thread)).filter(c=>!sent(thread,c))) || [];
    },
    async respond(session,thread,id,answers) {
      if (claimed.has(id)) throw gone();
      claimed.add(id);
      try {
        const result = await withOwner(session,thread,async owner => {
          await owner.call('thread/resume',{threadId:thread,excludeTurns:true});
          const turn = await latest(owner,thread);
          const card = asyncCards(thread,turn).find(c=>c.id === id);
          if (!card || sent(thread,card)) throw gone();
          const q = card.questions[0], a = answers?.[0];
          if (!Array.isArray(answers) || answers.length !== 1 || a?.id !== q.id || !Array.isArray(a.selected) ||
              a.selected.length > 1 || a.selected.some(s=>!q.options.some(o=>o.label===s)) ||
              (a.custom !== undefined && (typeof a.custom !== 'string' || a.custom.length > 12000)) ||
              (a.selected.length && a.custom?.trim())) throw new HttpError(400,'请选择一项，或填写自己的回答');
          const rows = [{questionItemId:q.id,question:q.question,answer:a.custom?.trim() || a.selected[0] || ''}];
          const text = '<send_user_message_question_reply>\n' + JSON.stringify(rows) + '\n</send_user_message_question_reply>';
          remember(thread,turn.id,id);
          try {
            await owner.call('turn/steer',{threadId:thread, expectedTurnId:turn.id,
              clientUserMessageId:messageId(id),input:[{type:'text',text,text_elements:[]}]});
          } catch (error) {
            if (error.rpcCode !== undefined) {
              const receipt=receipts.get(thread);
              if (receipt?.turn === turn.id) {
                receipt.ids=receipt.ids.filter(v=>v!==id); saveStoredJson(file,Object.fromEntries(receipts));
              }
            }
            throw error;
          }
          return {accepted:true};
        });
        if (!result) throw gone();
        return result;
      } finally { claimed.delete(id); }
    },
  };
}
