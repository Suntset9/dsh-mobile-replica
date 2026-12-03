import { elicitation, elicitationResponse } from './elicitation.js';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../store.js';
import { requireAccess } from '../device-access.js';

const replyTag = 'send_user_message_question_reply';
export function questionReplies(text) {
  const clean = text?.trim();
  if (!clean?.startsWith('<' + replyTag + '>') || !clean.endsWith('</' + replyTag + '>')) return [];
  try {
    const rows = JSON.parse(clean.slice(replyTag.length + 2, -(replyTag.length + 3)));
    const list = Array.isArray(rows) ? rows : [rows];
    return list.every(r => typeof r?.questionItemId === 'string' && (r.question === undefined || typeof r.question === 'string') && typeof r.answer === 'string') ? list : [];
  } catch { return []; }
}
export function readableReply(text) {
  const rows = questionReplies(text);
  return rows.length && rows.every(r => typeof r?.answer === 'string') ? rows.map(r => r.answer || '已跳过').join('\n') : text;
}
function answersFor(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) throw new HttpError(400, '请逐题作答');
  return questions.map(q => {
    const a = answers.find(row => row?.id === q.id);
    if (!a || !Array.isArray(a.selected) || a.selected.length > 1 ||
        a.selected.some(v => !q.options?.some(o => o.label === v)) ||
        (a.custom !== undefined && (typeof a.custom !== 'string' || a.custom.length > 12000)))
      throw new HttpError(400, '答案与当前提问不符');
    return [...a.selected, ...(a.custom?.trim() ? [a.custom.trim()] : [])];
  });
}
// A transcript preserves a question after its owner has closed it. Only a live
// server request has a response channel. Its opaque UI id expires with that channel.
export function codexQuestions({ resolve, notify, plans, asyncPrompts, changed = () => {} }) {
  const live = new Map();
  function remove(key, confirmed = false) {
    const row = live.get(key);
    if (row) {
      live.delete(key);
      row.confirm?.(confirmed);
      changed(row.session);
    }
  }
  return {
    ids(session) { return [...live.values()].filter(q => q.session === session).map(q => q.id).join(','); },
    hold(session, p, answer, key, source = 'local') {
      if (live.has(key)) return;
      const id = 'request/' + randomUUID();
      const questions = p.questions.map(q => ({id:q.id, question:q.question, header:q.header, options:q.options || []}));
      live.set(key, { session, native:p.threadId, id, questions, answer, source, turn:p.turnId });
      changed(session);
      notify({sessionId:session,title:'Codex 等待你回答',body:'打开原会话选择答案',tag:'codex-question-' + p.itemId});
    },
    form(session,p,answer,key,source='local') {
      if(live.has(key)) return;
      const form=elicitation(p);
      live.set(key,{session,native:p.threadId,id:'form/'+randomUUID(),questions:[],form,answer,source,turn:p.turnId});
      changed(session);
      notify({sessionId:session,title:'Codex 工具等待输入',body:form.title,tag:'codex-form-'+key});
    },
    resolved(key) { remove(key,true); },
    start(session, turn, source = 'local') {
      for (const [key,q] of live) if (q.source === source && q.session === session && q.turn && q.turn !== turn) remove(key);
    },
    end(session, turn, source = 'local') {
      for (const [key,q] of live) if (q.source === source && q.session === session && (!turn || q.turn === turn)) remove(key);
    },
    clear(source) { for (const [k,q] of live) if (!source || q.source === source) remove(k); },
    async list(session, device, tier) {
      const record = await resolve(session);
      if (!record?.native || record.archived) return [];
      const cards = [...live.values()].filter(q => q.session === session && q.native === record.native)
        .map(({id,questions,form}) => ({id,questions,...(form?{form}:{})}));
      if (asyncPrompts && ['standard','full'].includes(tier)) {
        const prompts = await asyncPrompts.list(session,record.native).catch(() => []);
        cards.push(...prompts);
      }
      if (cards.length || !plans || !['standard','full'].includes(tier)) return cards;
      return plans.list(session, record.native);
    },
    async respond(session, id, answers, tier) {
      const plan = typeof id === 'string' && id.startsWith('plan/');
      const asyncPrompt = typeof id === 'string' && id.startsWith('async/');
      if (plan || (asyncPrompt && asyncPrompts)) requireAccess(tier, 'session/send');
      const record = await resolve(session);
      if (record?.native && !record.archived) {
        if (asyncPrompt && asyncPrompts) return asyncPrompts.respond(session, record.native, id, answers);
        if (plan && plans) return plans.respond(session, record.native, id, answers);
        for (const [key,row] of live) if (row.id === id && row.session === session && row.native === record.native) {

          if (row.confirm) throw new HttpError(409,'这道提问正在处理');
          const values=row.form ? undefined : answersFor(row.questions,answers);
          const result=row.form ? elicitationResponse(row.form,answers) : {answers:Object.fromEntries(row.questions.map((q,i) => [q.id,{answers:values[i]}]))};
          if (row.source === 'desktop') {
            const ack = Promise.withResolvers();
            row.confirm = ack.resolve;
            const expire = () => { if (live.get(key) === row) remove(key); };
            const timer = setTimeout(expire,5000);
            try {
              row.answer(result);
              if (!await ack.promise) throw new HttpError(409,'提问状态已改变，请在原会话核对');
            } finally { clearTimeout(timer); expire(); }
          } else {
            row.answer(result);
            remove(key);
          }
          return {accepted:true};
        }
      }
      throw new HttpError(409, '这道提问已结束');
    },
  };
}
