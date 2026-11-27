import { randomUUID } from 'node:crypto';
import { HttpError } from './store.js';

function visibleQuestion({ id, question, header, detail, options, multiSelect, intent }) {
  return { id, question, header, detail, options: options?.map(({ label, description }) => ({ label, description })),
    multiSelect: Boolean(multiSelect),
    ...(intent?.kind === 'plan-review' ? { intent: { kind: 'plan-review', approve: intent.approve } } : {}) };
}

function validate(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) throw new HttpError(400, '请逐题提交答案');
  const byId = new Map(answers.map(a => [a?.id, a]));
  return questions.map(q => {
    const a = byId.get(q.id);
    const labels = new Set(q.options?.map(o => o.label));
    if (!a || !Array.isArray(a.selected) || (!q.multiSelect && a.selected.length > 1) ||
        new Set(a.selected).size !== a.selected.length || a.selected.some(label => !labels.has(label)) ||
        (a.custom !== undefined && (typeof a.custom !== 'string' || a.custom.length > 12000))) {
      throw new HttpError(400, '答案与当前题目的选项不符');
    }
    const custom = a.custom?.trim();
    if (q.intent?.kind === 'plan-review' && (a.selected.length !== 1 || (a.selected[0] === q.intent.approve && custom))) {
      throw new HttpError(400, '请选择批准计划或继续修改，修改意见请随继续修改提交');
    }
    return { id: q.id, selected: a.selected, ...(custom ? { custom } : {}) };
  });
}

export function createQuestions(ctx, { notify = () => {}, subscribed = () => false } = {}) {
  const pending = new Map();
  // A headless host has no downstream answerer. While the phone is in the foreground,
  // keep its blocking question available through brief stream reconnects.
  const readers = new Map();
  const graceMs = 20000;
  function hasReader(session) {
    for (const [device, reader] of readers) {
      if (Date.now() - reader.at >= graceMs) readers.delete(device);
      else if (reader.session === session) return true;
    }
    return false;
  }
  const timer = setInterval(() => {
    for (const entry of pending.values()) {
      if (entry.noProvider && !hasReader(entry.session) && !(subscribed() && Date.now() < entry.until)) entry.fail(entry.noProvider);
    }
  }, 4000);
  timer.unref?.();

  function continued(session) {
    const agent = ctx.get?.('agents')?.get(session);
    const service = ctx.get?.('userQuestions');
    const items = agent && service?.continued ? service.continued(agent) : [];
    return { agent, service, items };
  }

  return {
    waiting: session => [...pending.values()].some(p=>p.session===session),
    list(session, device) {
      readers.set(device, { session, at: Date.now() });
      const live = [...pending.values()].filter(p => p.session === session)
        .map(({ id, questions }) => ({ id, questions }));
      const later = continued(session).items.map(q => ({
        id: 'continued/' + q.callId, questions: q.questions.map(visibleQuestion),
      }));
      return [...live, ...later];
    },
    async hold(request, next) {
      const owner = request.agent?.session;
      const session = owner?.id || owner?.header?.id;
      if (!session || !request.questions?.length) return next();
      request.signal?.throwIfAborted();
      const id = randomUUID();
      const completion = Promise.withResolvers();
      const entry = { id, session, questions: request.questions.map(visibleQuestion),
        until: Date.now() + 90000, request, accept: completion.resolve, fail: completion.reject };
      pending.set(id, entry);
      const announcement = setTimeout(() => {
        if (pending.has(id)) notify({ title: request.questions.some(q => q.intent?.kind === 'plan-review') ? '计划等待评审' : '会话等待你回答',
          body: '打开会话查看并提交答案', sessionId: session, tag: 'question-' + id });
      }, 200);
      announcement.unref?.();
      const aborted = () => entry.fail(request.signal.reason || new Error('提问已取消'));
      request.signal?.addEventListener('abort', aborted, { once: true });
      // Run the existing desktop answerer as well. The first settlement owns the answer.
      Promise.resolve().then(next).then(entry.accept, error => {
        if (error?.code === 'NO_PROVIDER' && (hasReader(session) || subscribed()) && pending.has(id)) entry.noProvider = error;
        else entry.fail(error);
      });
      try { return await completion.promise; }
      finally { clearTimeout(announcement); pending.delete(id); request.signal?.removeEventListener('abort', aborted); }
    },
    respond(session, id, answers) {
      const entry = pending.get(id);
      if (entry && entry.session === session) {
        const batch = { answers: validate(entry.questions, answers) };
        pending.delete(id);
        entry.accept(batch);
        // Retire only the forwarded desktop card for this very same host request.
        const gateway = ctx.get?.('typertGateway') ?? Object.getOwnPropertyDescriptor(ctx, 'typertGateway')?.value;
        for (const item of gateway?.pendingRemoteEvents?.values() ?? []) {
          if (item.source?.request === entry.request) gateway.cancelRemoteEvent?.(item, new Error('已在手机回答'));
        }
        return { accepted: true };
      }
      if (typeof id === 'string' && id.startsWith('continued/')) {
        const { agent, service, items } = continued(session);
        const question = items.find(q => 'continued/' + q.callId === id);
        if (question) {
          const batch = { answers: validate(question.questions, answers) };
          try { if (service.answer(agent, question.callId, batch)) return { accepted: true }; }
          catch (error) { if (error.code !== 'REPLY_QUEUED') throw error; }
        }
      }
      throw new HttpError(409, '这道提问已处理或已取消');
    },
    close() {
      clearInterval(timer); readers.clear();
      // During a plugin reload a live desktop card can still finish its waterfall.
      for (const entry of pending.values()) if (entry.noProvider) entry.fail(entry.noProvider);
      pending.clear();
    },
  };
}
