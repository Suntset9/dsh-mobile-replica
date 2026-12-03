// The workspace controller owns all navigation and conversation rendering.
// This entry adapter owns only the lifetime of an authenticated browser tab.
import { AdminChatClient } from './admin-chat-client.js';

export function tabStorage() {
  const values = new Map();
  return {
    getItem:key => values.get(key) ?? null,
    setItem:(key,value) => values.set(key,String(value)),
    removeItem:key => values.delete(key),
    keys:() => [...values.keys()],
    clear:() => values.clear(),
  };
}

export function adminWorkspace() {
  if (location.pathname !== '/admin/conversation') return null;
  const target = new URLSearchParams(location.hash.slice(1));
  const client = new AdminChatClient(target.get('registration'), target.get('computer'));
  client.device.label = target.get('label')?.slice(0,120) || '所选网关';
  const storage = tabStorage();
  function watch(onClose) {
    let lastCheck = performance.now(), checking = false, closed = false;
    function close(message) {
      if (closed) return;
      closed = true;
      client.close(); storage.clear(); onClose(message);
    }
    async function check(force = false) {
      if (closed || checking || document.hidden || !client.access || (!force && performance.now() - lastCheck < 20000)) return;
      checking = true;
      try {
        await client.call(client.scope === 'workspace' ? 'device/access' : 'sessions');
        lastCheck = performance.now();
      } catch (error) {
        if ([401,403].includes(error.status)) {
          // A change of local scope rotates the grant. A live owner session can
          // obtain its new scope, while logout or disabled consent closes the tab.
          try { await client.connect(); await client.call('sessions'); }
          catch (denial) { close(denial.message); }
        } else if (!client.access || performance.now() >= client.access.deadline) close(error.message);
      } finally { checking = false; }
    }
    function reload() { close(); location.reload(); }
    client.onScopeChange = reload;
    const logout = globalThis.BroadcastChannel && new BroadcastChannel('dsh-admin-session');
    if (logout) logout.onmessage = ({data}) => { if (data === 'logout') { close(); location.replace('/admin'); } };
    window.addEventListener('pagehide', () => close());
    window.addEventListener('hashchange', reload);
    window.addEventListener('pageshow', event => { if (event.persisted) reload(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(true); });
    setInterval(() => void check(), 5000);
    return {close,check};
  }
  return {client,storage,watch};
}
