import { randomUUID } from 'node:crypto';
import { HttpError } from './store.js';

// Both answerers receive the same native request. A missing desktop answerer is
// not a decision while a phone is viewing the session or can receive a push.
export function createApprovals(ctx, { notify = () => {}, subscribed = () => false } = {}) {
  const pending = new Map(),
    readers = new Map();
  const decisions = [];
  const recent = (session) => {
    for (const [device, reader] of readers) {
      if (Date.now() - reader.at > 60000) readers.delete(device);
      else if (reader.session === session) return true;
    }
    return false;
  };
  return {
    waiting: (session) => [...pending.values()].some((p) => p.card.session === session),
    list(session, device) {
      if (!session) return [];
      if (device) readers.set(device, { session, at: Date.now() });
      return [...pending.values()]
        .filter((entry) => entry.card.session === session)
        .map((entry) => entry.card);
    },
    async hold(request, next) {
      const session = request.agent?.session?.id || request.agent?.session?.header?.id || request.sessionId;
      if (!session || pending.size >= 64) return next();
      if (request.signal?.aborted) return 'cancelled';
      const id = randomUUID(),
        answer = Promise.withResolvers();
      const card = {
        id,
        session,
        callId: request.callId,
        tool: String(request.toolName || ''),
        reason: String(request.reason || '').slice(0, 4000),
        ...(request.allowSession ? {allowSession:true} : {}),
        ...(request.allowOnce === false ? {allowOnce:false} : {}),
        ...(request.onceLabel ? {onceLabel:request.onceLabel} : {}),
        createdAt: Date.now(),
      };
      const done = (outcome) => {
        if (!pending.delete(id)) return;
        answer.resolve(outcome);
      };
      const entry = { request, card, done, alone: false };
      pending.set(id, entry);
      const abort = () => done('cancelled');
      request.signal?.addEventListener('abort', abort, { once: true });
      let timer;
      const unavailable = () => {
        if (!pending.has(id)) return;
        if (!entry.card.session || (!recent(session) && !subscribed())) return done('unavailable');
        entry.alone = true;
        timer = setTimeout(() => done('unavailable'), 90000);
        timer.unref?.();
      };
      Promise.resolve()
        .then(next)
        .then((value) => {
          if (!value || value === 'unavailable') unavailable();
          else done(value);
        }, unavailable);
      // A synchronous desktop decision should not produce a stale notification.
      const announcement = setTimeout(() => {
        if (pending.has(id))
          notify({
            title: '工具等待审批',
            body: card.tool || '打开会话查看请求',
            sessionId: session,
            tag: 'approval-' + id,
          });
      }, 200);
      announcement.unref?.();
      try {
        return await answer.promise;
      } finally {
        clearTimeout(timer);
        clearTimeout(announcement);
        request.signal?.removeEventListener('abort', abort);
      }
    },
    respond(id, outcome, session) {
      const entry = pending.get(id);
      if (!entry || entry.card.session !== session) throw new HttpError(409, '这条审批已不在等待结论');
      if (!(outcome==='rejected' || (outcome==='allowed-once' && entry.card.allowOnce!==false) ||
            (outcome==='allowed-session' && entry.card.allowSession))) throw new HttpError(400,'该请求不支持此审批范围');
      entry.done(outcome);
      decisions.push({ id, session, outcome, at: Date.now() });
      if (decisions.length > 20) decisions.shift();
      const gateway = ctx?.get?.('typertGateway') ?? (ctx && Object.getOwnPropertyDescriptor(ctx, 'typertGateway')?.value);
      for (const item of gateway?.pendingRemoteEvents?.values() || []) {
        if (item.source?.request === entry.request)
          gateway.cancelRemoteEvent(item, new Error('已在手机处理'));
      }
      return { ok: true, id, outcome };
    },
    recent: () => decisions.slice(),
    close() {
      readers.clear();
      for (const entry of pending.values()) {
        if (entry.alone) entry.done('unavailable');
        else {
          // Keep a live desktop decision effective after the mobile plugin unloads.
          // Hide its card and release the request only when the existing waterfall settles.
          entry.card.session = null;
        }
      }
    },
  };
}
