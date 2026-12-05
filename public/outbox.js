// IndexedDB serializes readwrite transactions from different windows on this origin.
export function openMobileDb() {
  return new Promise((resolve, reject) => {
    const op = indexedDB.open('dsh-mobile-replica', 2);
    op.onupgradeneeded = () => {
      if (!op.result.objectStoreNames.contains('device')) op.result.createObjectStore('device');
      if (!op.result.objectStoreNames.contains('outbox')) {
        const rows = op.result.createObjectStore('outbox', { keyPath: 'messageId' });
        rows.createIndex('owner', 'owner');
      }
    };
    op.onerror = () => reject(op.error);
    op.onsuccess = () => {
      op.result.onversionchange = () => op.result.close();
      resolve(op.result);
    };
  });
}

export const ownerOf = (device) => (device?.host && device.id ? device.host + '/' + device.id : '');
const orderRows = rows => rows.sort((a,b) => a.created - b.created || a.messageId.localeCompare(b.messageId));
function claimNext(rows, now) {
  const blocked = new Set();
  for (const row of orderRows(rows)) {
    if (blocked.has(row.session)) continue;
    blocked.add(row.session);
    if (!row.failed && !(row.until > now) && !(row.after > now))
      return {...row, token:crypto.randomUUID(), until:now + 120000, attempts:(row.attempts || 0) + 1};
  }
}

// Administrator tabs keep device state, drafts and deliveries in memory until
// logout or navigation. Paired devices retain their cross-tab IndexedDB leases.
export function tabDatabase() {
  return {device:new Map(), rows:new Map()};
}

// Replace the one current edit and remember the attachment cleanup in one transaction.
// Sending from another tab races against the same draft ID in outbox.put().
export function changeQueueDraft(db, key, {expected, next, release = [], acknowledged}) {
  const cleanupKey = key + '/cleanup';
  function update(head, pending = [], put, remove) {
    if (!acknowledged) {
      if ((head?.id || null) !== expected) return head;
      head = next || null;
      if (head) put(key,head); else remove(key);
    }
    if (acknowledged || release.length) {
      const remaining = new Map(pending.map(item => [item.id,item]));
      for (const {id,row} of release) remaining.set(id,{id,row});
      if (acknowledged) remaining.delete(acknowledged);
      if (remaining.size) put(cleanupKey,[...remaining.values()]); else remove(cleanupKey);
    }
    return head;
  }
  if (db.device instanceof Map) {
    const store = db.device;
    return update(structuredClone(store.get(key)),store.get(cleanupKey),
      (k,v) => store.set(k,structuredClone(v)),k => store.delete(k));
  }
  return new Promise((resolve,reject) => {
    const tx = db.transaction('device','readwrite'), store = tx.objectStore('device');
    const head = store.get(key), pending = store.get(cleanupKey);
    let result;
    pending.onsuccess = () => { result = update(head.result,pending.result,(k,v) => store.put(v,k),k => store.delete(k)); };
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('无法保存草稿'));
  });
}
export function outbox(db) {
  function transaction(mode, action) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('outbox', mode);
      let result;
      action(tx.objectStore('outbox'), (value) => {
        result = value;
      });
      tx.oncomplete = () => resolve(result);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('手机无法保存发件箱'));
    });
  }
  function change(id, owner, transform) {
    if (db.rows) {
      const row = db.rows.get(id);
      if (!row || row.owner !== owner) return;
      const updated = transform(row);
      if (updated === undefined) return;
      if (updated === null) db.rows.delete(id); else db.rows.set(id, updated);
      return true;
    }
    return transaction('readwrite', (store, done) => {
      const op = store.get(id);
      op.onsuccess = () => {
        const row = op.result;
        if (!row || row.owner !== owner) return;
        const updated = transform(row);
        if (updated === undefined) return;
        if (updated === null) store.delete(id);
        else store.put(updated);
        done(true);
      };
    });
  }
  return {
    put(row, composer) {
      if (db.rows) {
        if (db.rows.has(row.messageId)) throw new Error('消息已在发件箱');
        if (composer && (db.device.get(composer.key)?.id || null) !== (composer.ref?.id || null))
          throw new Error('草稿已变更，请重新打开会话');
        db.rows.set(row.messageId, structuredClone(row));
        if (composer) db.device.delete(composer.key);
        return;
      }
      if (!composer) return transaction('readwrite', store => store.add(row));
      // Hand off the edited input and clear the composer atomically.
      return new Promise((resolve,reject) => {
        const tx = db.transaction(['device','outbox'],'readwrite');
        const drafts = tx.objectStore('device');
        const current = drafts.get(composer.key);
        current.onsuccess = () => {
          if ((current.result?.id || null) !== (composer.ref?.id || null)) { tx.abort(); return; }
          tx.objectStore('outbox').add(row);
          drafts.delete(composer.key);
        };
        tx.oncomplete = resolve;
        tx.onerror = tx.onabort = () => reject(tx.error || new Error('草稿已在另一个窗口变化，请重新打开会话'));
      });
    },
    list: (owner) => db.rows ? orderRows([...db.rows.values()].filter(row => row.owner === owner)) :
      transaction('readonly', (store, done) => {
        const op = store.index('owner').getAll(owner);
        op.onsuccess = () =>
          done(orderRows(op.result));
      }),
    claim(owner, now = Date.now()) {
      if (db.rows) {
        const next = claimNext([...db.rows.values()].filter(row => row.owner === owner), now);
        if (next) db.rows.set(next.messageId, next);
        return next;
      }
      return transaction('readwrite', (store, done) => {
        const op = store.index('owner').getAll(owner);
        op.onsuccess = () => {
          const next = claimNext(op.result, now);
          if (next) {
            store.put(next);
            done(next);
          }
        };
      });
    },
    finish: (row, patch) =>
      change(row.messageId, row.owner, (live) => {
        if (live.token !== row.token) return;
        return patch ? { ...live, ...patch, token: '', until: 0 } : null;
      }),
    retry: (row) =>
      change(row.messageId, row.owner, (live) =>
        live.failed && !live.token ? { ...live, failed: '', after: 0 } : undefined
      ),
    discard: (row) =>
      change(row.messageId, row.owner, (live) => (live.token && live.until > Date.now() ? undefined : null)),
  };
}

export async function deliverQueued(client, row) {
  if (row.history) {
    const {session} = await client.call('codex/history-edit', {...row.history,session:row.session,requestId:row.messageId,targetOnly:true});
    const result = await deliverQueued(client, {...row,session,history:null});
    return {...result,historySession:session};
  }
  if (row.newChat) {
    if (row.initialModes) await client.newSession(row.cwd, row.newChat, row.initialModes);
    else await client.newSession(row.cwd, row.newChat);
  }
  if (row.attempts > 1) {
    const receipt = await client.delivery(row.session, row.messageId);
    if (receipt.state === 'accepted') return receipt.result || { accepted: true };
    if (receipt.state === 'pending') throw new Error('Mac 正在核对投递');
    if (receipt.state === 'unknown' || (row.command && receipt.state !== 'missing')) {
      throw Object.assign(new Error('命令或消息可能已执行，请在会话里核对'), { status: 409 });
    }
    if (row.mode === 'steer')
      throw Object.assign(new Error('插话的原轮次可能已经结束，请核对后重新操作'), { status: 409 });
  }
  return client.send(row.session, row.text, row.messageId, row.images, row.modelSelection, row.mode, ...(row.skills?.length || row.expectedTurn ? [row.queueDraft,row.skills,row.expectedTurn] : row.queueDraft ? [row.queueDraft] : []));
}
