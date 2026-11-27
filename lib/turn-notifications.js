// DSH publishes committed events for turns started by either client.
export function turnNotifications(notify, subscribed) {
  const replies = new Map();
  return (session, event) => {
    if (!['turn/start', 'turn/end', 'assistant/message'].includes(event.type)) return;
    const id = session.id || session.header?.id;
    if (!id) return;
    if (event.type === 'turn/start' || !subscribed()) {
      replies.delete(id);
      return;
    }
    if (event.type === 'assistant/message') {
      const text = event.data.message?.content
        ?.filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
        .trim();
      if (text) replies.set(id, text.slice(0, 120));
    } else if (event.type === 'turn/end') {
      const body = replies.get(id);
      replies.delete(id);
      const kind = event.data.reason?.kind;
      if (kind === 'error')
        notify({
          sessionId: id,
          title: '会话运行失败',
          body: '打开会话查看本轮结果',
          tag: 'failure-' + id + '-' + event.seq,
        });
      else if (body && !['cancelled', 'aborted', 'interrupted'].includes(kind)) {
        notify({ sessionId: id, title: '会话有新回复', body, tag: 'reply-' + id + '-' + event.seq });
      }
    }
  };
}
