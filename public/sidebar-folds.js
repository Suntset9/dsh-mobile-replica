import { ownerOf } from './outbox.js';

export function sidebarFolds(client, redraw, storage = globalThis.localStorage) {
  let owner, state, syncing;
  const selectOwner = () => {
    const next = ownerOf(client.device);
    if (next !== owner) {
      owner = next; syncing = null;
      try { state = JSON.parse(storage.getItem('sidebar-folds:' + owner)); } catch { state = null; }
      state ||= { folded: [], pending: {} };
    }
  };
  const persist = () => {
    try { storage.setItem('sidebar-folds:' + owner, JSON.stringify(state)); } catch {}
  };
  async function sync() {
    selectOwner();
    if (syncing || !owner || !client.info || !navigator.onLine) return;
    const target = state;
    syncing = target;
    try {
      do {
        const sent = {...target.pending};
        let result, localOnly = false;
        try { result = await client.call('sidebar/folds', { changes: sent }); }
        catch (error) {
          if (error.status !== 403 || !Object.keys(sent).length) throw error;
          localOnly = true;
          result = await client.call('sidebar/folds');
        }
        if (target !== state || owner !== ownerOf(client.device)) return;
        for (const [key,value] of Object.entries(sent)) {
          if (!localOnly && state.pending[key] === value) delete state.pending[key];
        }
        const folded = new Set(result.folded);
        for (const [key, value] of Object.entries(state.pending)) {
          if (value) folded.add(key); else folded.delete(key);
        }
        state.folded = [...folded]; persist(); redraw();
        if (localOnly) break;
      } while (Object.keys(target.pending).length);
    } catch { /* Local choices remain available while offline or on an older gateway. */ }
    finally { if (syncing === target) syncing = null; }
  }
  return {
    has(key) { selectOwner(); return state.folded.includes(key); },
    set(key,value) {
      selectOwner(); state.pending[key] = value;
      state.folded = state.folded.filter(k => k !== key);
      if (value) state.folded.push(key);
      persist(); void sync();
    },
    sync
  };
}
