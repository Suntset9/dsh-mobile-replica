// The workspace controller owns all navigation and conversation rendering.
// This entry adapter owns only the lifetime of an authenticated browser tab.
import { AdminChatClient } from './admin-chat-client.js?v=0.24.17';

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
  async function open(card) {
    const retry = card.querySelector('#admin-retry'), paired = card.querySelector('#admin-use-pair');
    const status = card.querySelector('[role="status"]');
    card.querySelector('h1').textContent = client.device.label;
    paired.onclick = () => {
      const params = new URLSearchParams(target);
      params.set('mode','paired');
      location.replace('/admin/chat#' + params);
    };
    card.hidden = false;
    try {
      for (;;) {
        client.life.signal.throwIfAborted();
        retry.disabled = true;
        try { await client.open(); return; }
        catch (error) {
          const unavailable = error.status === 403 && error.code === 'gateway_unavailable';
          if (!unavailable && error.name !== 'TypeError' && error.name !== 'TimeoutError' && !(error.status >= 500)) throw error;
          status.textContent = unavailable
            ? '等待后台连接。请确认这项服务的公网隧道已连接，并已开启「允许后台聊天」。恢复后会自动打开会话。'
            : '暂时连不上网关，恢复后会自动重试。';
          paired.hidden = !unavailable;
        }
        retry.hidden = false;
        retry.disabled = false;
        await waitForRetry(retry, client.life.signal);
      }
    } finally { card.hidden = true; }
  }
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
  return {client,storage,watch,open};
}

async function waitForRetry(button, signal) {
  const listeners = new AbortController(), options = {signal:listeners.signal};
  let timer;
  try {
    await new Promise((resolve,reject) => {
      signal.throwIfAborted();
      const visible = () => { if (!document.hidden) resolve(); };
      button.addEventListener('click', resolve, options);
      window.addEventListener('online', visible, options);
      document.addEventListener('visibilitychange', visible, options);
      signal.addEventListener('abort', () => reject(signal.reason), options);
      timer = setTimeout(visible, 20000);
    });
  } finally { clearTimeout(timer); listeners.abort(); }
}
