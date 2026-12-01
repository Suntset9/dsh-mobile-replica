import { outbox, ownerOf, deliverQueued } from './outbox.js';

// Each drain holds its own paired transport. A host switch cannot redirect a queued send.
export function phoneDelivery({ client, database, current, box, onSent, onAuth, onError }) {
  let active = false,
    revision = 0;
  const checked = new Map();
  async function paint() {
    const rev = ++revision,
      owner = ownerOf(client.device),
      chat = current();
    box.replaceChildren();
    box.hidden = true;
    if (!database() || !owner || !chat) return;
    const store = outbox(database());
    const rows = (await store.list(owner)).filter((row) => row.session === chat.id);
    if (rev !== revision || owner !== ownerOf(client.device) || current()?.id !== chat.id) return;
    for (const row of rows) {
      const line = document.createElement('div'),
        label = document.createElement('span');
      label.textContent =
        (row.failed || (row.token && row.until > Date.now() ? '正在投递' : '等待连接')) +
        ' · ' +
        (row.text.slice(0, 46) || row.images.length + ' 张图片');
      line.append(label);
      const button = (title, act) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'quiet small';
        b.textContent = title;
        b.onclick = () => act().catch(onError);
        line.append(b);
      };
      if (row.failed)
        button('重试', async () => {
          await store.retry(row);
          await paint();
          await flush();
        });
      if (!row.token || row.until <= Date.now())
        button('移除', async () => {
          await store.discard(row);
          await paint();
          void flush();
        });
      box.append(line);
    }
    box.hidden = rows.length === 0;
  }
  async function flush() {
    const device = client.device,
      owner = ownerOf(device);
    if (active || !client.info || !owner || !database() || !navigator.onLine || document.hidden) return;
    const sender = client.forCurrentDevice();
    const store = outbox(database());
    active = true;
    try {
      // Another window can own a send, or iOS may have closed that window after the Mac accepted it.
      // A delivery lookup can clear its exact lease without submitting the message a second time.
      const now = Date.now();
      for (const [key, time] of checked) if (now - time >= 15000) checked.delete(key);
      for (const leased of (await store.list(owner)).filter(
        (r) => !r.history && r.token && r.until > now && !checked.has(r.token)
      )) {
        checked.set(leased.token, now);
        const receipt = await sender.delivery(leased.session, leased.messageId).catch(() => null);
        if (
          receipt?.state === 'accepted' &&
          (await store.finish(leased, null)) &&
          owner === ownerOf(client.device)
        ) {
          await onSent(leased, receipt.result || { accepted: true });
        }
      }
      while (owner === ownerOf(client.device) && navigator.onLine && !document.hidden) {
        const row = await store.claim(owner);
        if (!row) break;
        try {
          const response = await deliverQueued(sender, row);
          const cleared = await store.finish(row, null);
          if (cleared && owner === ownerOf(client.device)) await onSent(row, response);
        } catch (error) {
          const permanent =
            error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status);
          await store.finish(row, {
            failed: permanent ? error.message : '',
            after: Date.now() + Math.min(30000, row.attempts * 2000),
          });
          if (error.status === 401 && owner === ownerOf(client.device)) {
            await onAuth(error);
            break;
          }
        }
      }
    } finally {
      if (sender.needsProbe && client.device === device && client.base === sender.base) client.needsProbe = true;
      active = false;
      await paint();
    }
  }
  async function hasHistory(owner, session, itemId) {
    return (await outbox(database()).list(owner)).some(row => row.session === session && row.history?.itemId === itemId);
  }
  return { paint, flush, hasHistory, put: (row, composer) => outbox(database()).put(row, composer) };
}
