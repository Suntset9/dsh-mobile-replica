export const hostOf = device => device?.host || device?.hid || '';

// Some older installations saved only "current". Read it in the same
// transaction as the list so that pairing another computer also preserves it.
function computers(db, change) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('device', change ? 'readwrite' : 'readonly');
    const store = tx.objectStore('device');
    const active = store.get('current');
    const saved = store.get('hosts');
    let result;
    saved.onsuccess = () => {
      const known = new Map();
      for (const entry of Array.isArray(saved.result) ? saved.result : []) {
        if (entry?.id && hostOf(entry)) known.set(hostOf(entry), entry);
      }
      const current = active.result;
      if (current?.id && hostOf(current) && !known.has(hostOf(current))) {
        known.set(hostOf(current), current);
      }
      if (change) change(store, known, current);
      result = [...known.values()];
      if (change) store.put(result, 'hosts');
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
  return computers(db, (store, known, current) => {
    const id = hostOf(device);
    if (known.get(id)?.id === device.id) known.delete(id);
    if (hostOf(current) === id && current?.id === device.id) store.delete('current');
  });
}
