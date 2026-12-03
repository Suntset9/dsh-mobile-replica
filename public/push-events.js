const validSession = id => typeof id === 'string' && /^session-[\w-]{1,100}$/.test(id);
const shownCache = 'replica-notification-shown';
const shownPrefix = '/m/notification-shown/';
const validHost = id => typeof id === 'string' && /^[\w-]{43}$/.test(id);
const scopeHost = new URL(self.registration.scope).pathname.match(/^\/m\/push-host\/([\w-]{43})\/$/)?.[1] || '';
async function saveClick(id, hostId) {
  if (!validSession(id)) return;
  const key = '/m/notification-open/' + Date.now() + '-' + crypto.randomUUID();
  await (await caches.open('replica-notification-opens')).put(key, new Response(validHost(hostId) ? JSON.stringify({sessionId:id,hostId}) : id));
}
// ── 推送 ─────────────────────────────────────────────────────────────
// iOS 把 PWA 切到后台后会挂起整个 JS，页面里的 Notification 也随之停；
// 只有 Service Worker 的 push 事件还活着，所以「关了页面也能收到」全靠这一段。
self.addEventListener('push', event => {
  let payload = { title: 'DSH Mobile', body: '', sessionId: '' };
  try { if (event.data) payload = { ...payload, ...event.data.json() }; } catch { payload.body = event.data ? event.data.text() : ''; }
  const proposed = event.notification;
  if (proposed) payload = { title:proposed.title, body:proposed.body, sessionId:proposed.data?.sessionId, hostId:proposed.data?.hostId };
  const sessionId = validSession(payload.sessionId) ? payload.sessionId : '';
  // A scoped registration is authoritative even when sending from an older gateway.
  const hostId = scopeHost || (validHost(payload.hostId) ? payload.hostId : '');
  const tag = proposed?.tag || (sessionId ? 'dsh:' + sessionId + ':' + (hostId ? hostId+':' : '') + (payload.tag || 'reply') : payload.tag || 'dsh-reply');
  event.waitUntil((async () => {
    if (sessionId) try {
      const cache = await caches.open(shownCache);
      const key = shownPrefix + encodeURIComponent(tag);
      await cache.put(key, Response.json({sessionId, hostId, at:Date.now(), review:payload.title === '计划等待评审'}));
      const entries = await cache.keys();
      await Promise.all(entries.slice(0, Math.max(0, entries.length - 12)).map(item => cache.delete(item)));
    } catch { /* Showing the notification also works without Cache Storage. */ }
    // For a declarative push, WebKit already has the visible notification and its native launch URL.
    if (proposed) return;
    await self.registration.showNotification(payload.title || 'DSH Mobile', {
      body:payload.body || '会话有新动态', tag, renotify:true, data:{sessionId,hostId},
      icon:'/m/icon-192.png?v=whale', badge:'/m/whale-badge.png',
    });
  })());
});

self.addEventListener('notificationclose', event => {
  if (event.notification.tag?.startsWith('dsh:')) event.waitUntil(caches.open(shownCache)
    .then(cache => cache.delete(shownPrefix + encodeURIComponent(event.notification.tag))).catch(() => {}));
});

self.addEventListener('notificationclick', event => {
  const supplied = event.notification.data?.sessionId;
  const tag = event.notification.tag || '';
  const sessionId = validSession(supplied) ? supplied : tag.match(/^dsh:(session-[\w-]{1,100}):/)?.[1];
  const target = new URL(sessionId ? '/m/open/' + sessionId : '/m/', self.location.origin);
  const hostId = scopeHost || (validHost(event.notification.data?.hostId) ? event.notification.data.hostId : tag.match(/^dsh:session-[\w-]{1,100}:([\w-]{43}):/)?.[1] || '');
  if (hostId && sessionId) target.searchParams.set('computer',hostId);
  if (sessionId) target.hash = 'session=' + sessionId; // Installed pages before 0.21.2 read the fragment.
  event.notification.close();
  event.waitUntil((async () => {
    await saveClick(sessionId,hostId).catch(() => {});
    const windows = (await self.clients.matchAll({ type:'window', includeUncontrolled:true })).filter(client => {
      const url = new URL(client.url);
      return url.origin === self.location.origin && (/^\/m\/(?:(?:index|computers)\.html|open\/session-[\w-]{1,100})?$/.test(url.pathname));
    });
    const client = windows.find(win=>win.focused) || windows.find(win=>win.visibilityState === 'visible') || windows[0];
    if (client) {
      try {
        const inChat = new URL(client.url).pathname !== '/m/computers.html';
        if (inChat && !sessionId) { await client.focus(); return; }
        if (inChat && client.visibilityState === 'visible' && await handOff(client, sessionId, hostId)) { await client.focus(); return; }
        const moved = await client.navigate(target.href);
        if (moved) { await moved.focus(); return; }
      } catch { /* A provisional iOS window may not yet be navigable or focusable. */ }
    }
    const opened = await self.clients.openWindow(target.href);
    if (sessionId) opened?.postMessage({kind:'push-open',sessionId,hostId});
  })());
});

// Preserve the draft in a live window. A provisional window cannot acknowledge a hand-off.
function handOff(client, sessionId, hostId) {
  const channel = new MessageChannel();
  return new Promise(resolve => {
    function end(ok) { clearTimeout(timer); channel.port1.close(); resolve(ok); }
    const timer = setTimeout(() => end(false), 700);
    channel.port1.onmessage = event => end(event.data === sessionId);
    try { client.postMessage({kind:'push-open',sessionId,hostId}, [channel.port2]); } catch { end(false); }
  });
}
