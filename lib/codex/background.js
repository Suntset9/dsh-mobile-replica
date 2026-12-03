// A short desktop-only turn can finish between two connections. Reconcile completed
// native turns as well as subscribing to live threads while a phone has Web Push.
export function desktopBackground({
  desktop,
  rpc,
  live,
  subscribed,
  notify,
  interval = 5000,
  now = Date.now,
}) {
  let since = now(),
    previous = new Map(),
    active = false,
    closed = false;
  async function poll() {
    if (active || closed) return;
    if (!subscribed()) {
      since = now();
      previous.clear();
      return;
    }
    active = true;
    try {
      const rows = await desktop.recent();
      await live?.watchLoaded(rows.filter((t) => !t.mobileAlias)).catch(() => {});
      const next = new Map();
      for (const thread of rows) {
        if (closed || !subscribed()) return;
        next.set(thread.id, thread.updatedAt);
        if (
          thread.updatedAt * 1000 < since - 1000 ||
          (previous.get(thread.id) === thread.updatedAt && thread.status?.type !== 'active')
        )
          continue;
        try {
          let turns;
          if (thread.historyMode !== 'legacy') {
            try {
              turns = (
                await rpc.call('thread/turns/list', {
                  threadId: thread.id,
                  limit: 12,
                  sortDirection: 'desc',
                  itemsView: 'notLoaded',
                })
              ).data;
            } catch (error) {
              if (error.rpcCode !== -32601 && !/not supported|legacy/i.test(error.message)) throw error;
            }
          }
          if (!turns)
            turns = (
              await rpc.call('thread/read', {
                threadId: thread.id,
                includeTurns: true,
              })
            ).thread.turns
              .slice(-12)
              .reverse();
          for (const turn of turns.slice().reverse()) {
            if (closed || !subscribed()) return;
            if (
              !['completed', 'failed'].includes(turn.status) ||
              !turn.completedAt ||
              turn.completedAt * 1000 < since
            )
              continue;
            notify({
              sessionId: thread.mobileAlias || 'session-codex-' + thread.id,
              tag: 'codex-' + turn.id,
              title: turn.status === 'failed' ? 'Codex 运行失败' : '会话有新回复',
              body: '打开原会话查看本轮结果',
            });
          }
          if (!turns[0]?.completedAt) next.delete(thread.id);
        } catch {
          next.delete(thread.id);
        }
      }
      previous = next;
    } finally {
      active = false;
    }
  }
  const timer = setInterval(() => void poll().catch(() => {}), interval);
  timer.unref();
  return {
    poll,
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
}
