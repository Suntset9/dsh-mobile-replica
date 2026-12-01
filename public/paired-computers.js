export const hostOf = device => device?.host || device?.hid || '';

const recordKey = host => 'paired-computer:' + host;
const removalKey = host => 'removed-computer:' + host;
const prefixRange = prefix => IDBKeyRange.bound(prefix, prefix + '\uffff');
const mostRecent = entries => [...entries.values()].sort((a, b) => (b.at || 0) - (a.at || 0))[0];

// Each computer has its own record, including its non-extractable keys. Older
// pages may still be open and update "hosts" or "current" in another window.
function computers(db, change, clearOutbox = false) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(clearOutbox ? ['device', 'outbox'] : 'device', change ? 'readwrite' : 'readonly');
    const store = tx.objectStore('device');
    const active = store.get('current');
    const legacy = store.get('hosts');
    const records = store.getAll(prefixRange(recordKey('')));
    const removals = store.getAll(prefixRange(removalKey('')));
    let result, failure;
    removals.onsuccess = () => {
      const allowed = new Map(removals.result.map(marker => [marker.host, marker.id]));
      const stored = new Map(records.result.map(device => [hostOf(device), device]));
      const known = new Map();
      const oldList = Array.isArray(legacy.result) ? legacy.result : [];
      for (const device of [...records.result, ...oldList, active.result]) {
        const host = hostOf(device);
        if (!host || !device.id || (allowed.has(host) && allowed.get(host) !== device.id)) continue;
        const previous = known.get(host);
        if (!previous || (device.at || 0) > (previous.at || 0)) known.set(host, device);
      }
      const state = { known, current: active.result };
      if (state.current && known.get(hostOf(state.current))?.id !== state.current.id)
        state.current = known.get(hostOf(state.current)) || mostRecent(known);
      if (change) {
        try { change(state, store, oldList, allowed); }
        catch (error) { failure = error; tx.abort(); return; }
        if (state.current !== active.result) {
          if (state.current) store.put(state.current, 'current');
          else store.delete('current');
        }
        for (const [host, device] of known) {
          if (device !== stored.get(host)) store.put(device, recordKey(host));
        }
        for (const host of stored.keys()) if (!known.has(host)) store.delete(recordKey(host));
      }
      result = { list: [...known.values()], current: state.current };
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => reject(failure || tx.error || new Error('无法读取或保存已配对的电脑'));
  });
}

export const listComputers = async db => (await computers(db)).list;
export const currentComputer = async db => (await computers(db)).current;

export async function saveComputer(db, device, { select = false, paired = false } = {}) {
  const saved = await computers(db, (state, store, oldList, allowed) => {
    // A delayed route refresh from another tab must not change the selection
    // or restore an identity that has since been revoked or paired again.
    const host = hostOf(device);
    if (!select && (state.current?.id !== device.id || hostOf(state.current) !== host)) return;
    if (!paired && state.known.get(host)?.id !== device.id)
      throw new Error('这份配对已变更，请重新选择电脑。');
    // Only a fresh pairing handshake can reintroduce a forgotten computer.
    if (paired && allowed.has(host)) store.put({ host, id: device.id }, removalKey(host));
    const entry = { ...device, hid: host, at: Date.now() };
    state.known.set(host, entry);
    state.current = entry;
  });
  return saved.list;
}

function clearComputerData(store, host, directoryId) {
  const owners = host + '/';
  for (const prefix of ['list:', 'chat:', 'projects:', 'selected-project:', 'offline-history:', 'composer:["', 'queue-composer:["'])
    store.delete(prefixRange(prefix + owners));
  const queue = store.transaction.objectStore('outbox');
  const rows = queue.index('owner').openKeyCursor(prefixRange(owners));
  rows.onsuccess = () => {
    const cursor = rows.result;
    if (cursor) { queue.delete(cursor.primaryKey); cursor.continue(); }
  };
  if (directoryId) {
    const admission = store.get('directory-admission');
    admission.onsuccess = () => {
      if (admission.result?.parent === directoryId) store.delete('directory-admission');
    };
  }
}

export async function removeComputer(db, device, { forgetLocally = false } = {}) {
  const saved = await computers(db, (state, store, oldList) => {
    const host = hostOf(device), entry = state.known.get(host);
    if (!entry) return;
    if (entry.id !== device.id) {
      if (forgetLocally) throw new Error('这台电脑已重新配对，请重新选择要移除的电脑。');
      return;
    }
    state.known.delete(host);
    store.put({ host, id: null }, removalKey(host));
    if (oldList.some(item => hostOf(item) === host))
      store.put(oldList.filter(item => hostOf(item) !== host), 'hosts');
    if (hostOf(state.current) === host) state.current = forgetLocally ? mostRecent(state.known) : undefined;
    if (forgetLocally) clearComputerData(store, host, entry.discovery?.id);
  }, forgetLocally);
  return saved.list;
}

// Read only cache key names. A previous visit is useful evidence when a pairing
// is missing, but cached conversations never qualify a computer for access.
export function visitedComputers(db) {
  return new Promise((resolve, reject) => {
    const query = db.transaction('device').objectStore('device').getAllKeys(prefixRange('list:'));
    query.onsuccess = () => resolve([...new Set(query.result.map(key => /^list:([\w-]{43})\/[a-f0-9]{64}$/.exec(key)?.[1]).filter(Boolean))]);
    query.onerror = () => reject(query.error);
  });
}
