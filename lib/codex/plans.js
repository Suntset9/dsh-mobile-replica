import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { HttpError, readStoredJson, saveStoredJson } from '../store.js';

const approve = '是，实施此计划';
const revise = '修改计划';
const ended = () => new HttpError(409, '这份计划已处理或会话状态已改变');
const unavailable = error => ['ENOENT','ECONNREFUSED','ECONNRESET'].includes(error.code) ||
  [503,504].includes(error.status) || error.rpcCode === -32601 ||
  /not loaded|not found|no rollout|not materializ|writer lock|active writer|not supported/i.test(error.message);

// A proposed plan is a typed item in a completed turn. It is not a server
// request, and Markdown in an ordinary assistant message must never create one.
async function latestPlan(rpc, threadId) {
  let turn, item;
  try {
    const { data } = await rpc.call('thread/timeline/list', { threadId, limit: 8 });
    const last = data.findLast(e => e.type !== 'realtime');
    if (last?.type !== 'turnCompleted' || last.status !== 'completed') return;
    turn = last.turnId;
    item = data.findLast(e => e.type === 'item' && e.turnId === turn && e.item.type !== 'reasoning')?.item;
  } catch (error) {
    if (error.rpcCode !== -32601 && !/timeline.*not supported|not supported.*timeline/i.test(error.message)) throw error;
    const { data } = await rpc.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' });
    if (data[0]?.status !== 'completed') return;
    turn = data[0].id;
    item = data[0].items.findLast(i => i.type !== 'reasoning');
  }
  if (!turn || item?.type !== 'plan' || !item.id || !item.text?.trim()) return;
  const digest = createHash('sha256').update(JSON.stringify([threadId,turn,item.id,item.text])).digest('base64url');
  return { id: 'plan/' + digest, text: item.text };
}

function decision(answers) {
  const a = answers?.[0];
  if (!Array.isArray(answers) || answers.length !== 1 || a?.id !== 'decision' ||
      !Array.isArray(a.selected) || a.selected.length > 1 ||
      a.selected.some(x => x !== approve && x !== revise) ||
      (a.custom !== undefined && (typeof a.custom !== 'string' || a.custom.length > 12000)))
    throw new HttpError(400, '请选择一项计划操作');
  const feedback = a.custom?.trim();
  if (a.selected[0] === approve && feedback) throw new HttpError(400, '请分别提交实施决定或修改意见');
  if (a.selected[0] === revise && !feedback) throw new HttpError(400, '请填写要修改的内容');
  return a.selected[0] === approve ? { trigger: 'plan_implementation', text: 'Please implement the plan.' }
    : feedback ? { trigger: 'plan_feedback', text: feedback } : {};
}

export function codexPlans({ root, reader, withOwner }) {
  const path = join(root, 'codex-plan-decisions.json');
  const handled = new Map(Object.entries(readStoredJson(path) || {}));
  const save = () => saveStoredJson(path, Object.fromEntries(handled));
  async function current(owner, threadId, id) {
    const { thread, collaborationMode } = await owner.call('thread/resume', { threadId, excludeTurns: true });
    if (thread?.id !== threadId || thread.status?.type !== 'idle' || collaborationMode?.mode !== 'plan') return;
    const { data } = await owner.call('thread/queue/list', { threadId, limit: 1 });
    if (data.length || handled.get(threadId) === id || (await latestPlan(owner, threadId))?.id !== id) return;
    return collaborationMode;
  }
  return {
    async list(session, threadId) {
      let plan;
      try {
        plan = await latestPlan(reader, threadId);
        if (!plan || handled.get(threadId) === plan.id) return [];
        const mode = await withOwner(session, threadId, owner => current(owner, threadId, plan.id));
        if (!mode) return [];
      } catch (error) {
        if (unavailable(error)) return [];
        throw error;
      }
      return [{ id: plan.id, questions: [{ id: 'decision', question: '实施此计划？',
        options: [{ label: approve }, { label: revise, description: '在下方填写修改意见' }],
        intent: { kind: 'codex-plan', approve, planText: plan.text },
      }] }];
    },
    async respond(session, threadId, id, answers) {
      if (handled.get(threadId) === id || (await latestPlan(reader, threadId))?.id !== id) throw ended();
      const { trigger, text } = decision(answers);
      const accepted = await withOwner(session, threadId, async owner => {
        const mode = await current(owner, threadId, id);
        if (!mode || handled.get(threadId) === id) throw ended();
        // Write the claim before issuing the native action. A lost response or
        // a gateway restart must not re-execute a plan on a phone retry.
        const previous = handled.get(threadId);
        handled.set(threadId, id);
        try { save(); } catch (error) {
          previous ? handled.set(threadId, previous) : handled.delete(threadId);
          throw error;
        }
        const collaborationMode = trigger === 'plan_feedback' ? mode :
          { mode: 'default', settings: { ...mode.settings, developer_instructions: null } };
        try {
          if (trigger) await owner.call('turn/start', { threadId, turnTrigger: trigger, collaborationMode,
            clientUserMessageId: randomUUID(), input: [{ type: 'text', text }] });
          else await owner.call('thread/settings/update', { threadId, collaborationMode });
        } catch (error) {
          // An explicit rejection did not apply the action. A transport error
          // is ambiguous; keep its claim until the user checks the desktop.
          if (error.rpcCode !== undefined && handled.get(threadId) === id) {
            previous ? handled.set(threadId, previous) : handled.delete(threadId);
            save();
          }
          throw error;
        }
        return { accepted: true };
      });
      if (!accepted) throw ended();
      return accepted;
    },
  };
}
