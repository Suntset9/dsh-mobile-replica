export const hostOf = device => device?.host || device?.hid || '';

const recordKey = host => 'paired-computer:' + host;
const prefixRange = prefix => IDBKeyRange.bound(prefix, prefix + '\uffff');

// Each computer has its own record, including its non-extractable keys. Older
// pages may still be open and update "hosts" or "current" in another window.
function computers(db, change) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('device', change ? 'readwrite' : 'readonly');
    const store = tx.objectStore('device');
    const active = store.get('current');
    const legacy = store.get('hosts');
    const records = store.getAll(prefixRange(recordKey('')));
    let result;
    records.onsuccess = () => {
      const stored = new Map(records.result.map(device => [hostOf(device), device]));
      const known = new Map(stored);
      const oldList = Array.isArray(legacy.result) ? legacy.result : [];
      const current = active.result;
      for (const device of [...oldList, current]) {
        const host = hostOf(device);
        if (!host || !device.id) continue;
        const previous = known.get(host);
        if (!previous || (device.at || 0) > (previous.at || 0)) known.set(host, device);
      }
      if (change) {
        change(store, known, current, oldList);
        for (const [host, device] of known) {
          if (device !== stored.get(host)) store.put(device, recordKey(host));
        }
        for (const host of stored.keys()) if (!known.has(host)) store.delete(recordKey(host));
      }
      result = [...known.values()];
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('无法读取或保存已配对的电脑'));
  });
}

export const listComputers = db => computers(db);

export function saveComputer(db, device, { select = false } = {}) {
  return computers(db, (store, known, current) => {
    // A delayed route refresh from another tab must not change the selection
    // or restore an identity that has since been revoked or paired again.
    if (!select && (current?.id !== device.id || hostOf(current) !== hostOf(device))) return;
    const entry = { ...device, hid: hostOf(device), at: Date.now() };
    known.set(entry.hid, entry);
    store.put(entry, 'current');
  });
}

export function removeComputer(db, device) {
  return computers(db, (store, known, current, oldList) => {
    const id = hostOf(device);
    if (known.get(id)?.id === device.id) {
      known.delete(id);
      if (oldList.some(item => hostOf(item) === id)) store.put(oldList.filter(item => hostOf(item) !== id), 'hosts');
    }
    if (hostOf(current) === id && current?.id === device.id) store.delete('current');
  });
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
