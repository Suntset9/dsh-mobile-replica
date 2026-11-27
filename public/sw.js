const cacheName = 'replica-shell-0.21.2';
const files = ['/m/', '/m/app.js', '/m/text-input.js', '/m/child-view.js', '/m/client.js', '/m/markdown.js',
  '/m/markdown-controls.js', '/m/model-picker.js', '/m/session-modes.js', '/m/effort-slider.js', '/m/message-tools.js', '/m/mobile-ui.js', '/m/workspace-picker.js', '/m/operations.js', '/m/review-tools.js', '/m/references.js', '/m/more-tools.js', '/m/archive.js', '/m/outbox.js', '/m/phone-delivery.js', '/m/notification-open.js', '/m/history.js', '/m/offline-history.js', '/m/share-import.js', '/m/sidebar-folds.js', '/m/interactions.js', '/m/heal.js', '/m/bridge.js', '/m/protocol.js', '/m/style.css', '/m/app.webmanifest', '/m/icon-192.png', '/m/icon-512.png'];
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(cacheName);
  await cache.addAll(files.map(file => new Request(file,{cache:'reload',signal:AbortSignal.timeout(15000)})));
  const responses = await cache.matchAll();
  if (responses.length !== files.length || responses.some(r => 'replica-shell-'+r.headers.get('X-Replica-Shell') !== cacheName))
    throw new Error('静态资源尚未全部更新');
  if (!self.registration.active) await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('replica-shell-') && key !== cacheName) await caches.delete(key);
  await self.clients.claim();
})()));
// Share targets POST to this installed worker. Nothing is sent to the Mac until confirmed in the PWA.
async function receiveShare(request) {
  const redirect = key => Response.redirect(new URL('/m/#share='+key, self.location.origin),303);
  try {
    if (Number(request.headers.get('content-length')) > 33*1024*1024) return redirect('large');
    const form = await request.formData(), files = form.getAll('files').filter(f=>typeof f !== 'string');
    const text = ['title','text','url'].map(k=>form.get(k)).filter(v=>typeof v === 'string' && v.trim());
    if (files.length > 10 || files.reduce((n,f)=>n+f.size,0) > 32*1024*1024 || text.join('\n').length > 12000) return redirect('large');
    if (!files.length && !text.length) return redirect('empty');
    const id = Date.now()+'-'+crypto.randomUUID(), box = await caches.open('replica-incoming');
    const keys = await box.keys();
    await Promise.all(keys.filter((r,i)=>i<keys.length-2 || Date.now()-Number(new URL(r.url).pathname.split('/').pop().split('-')[0])>1800000).map(r=>box.delete(r)));
    const safe = new FormData();
    for (const f of files) safe.append('files',f,f.name);
    safe.set('text',[...new Set(text)].join('\n'));
    await box.put('/m/incoming/'+id,new Response(safe));
    return redirect(id);
  } catch { return redirect('failed'); }
}
// The shell can still render its reconnect screen during a desktop restart.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname === '/m/share' && event.request.method === 'POST' && event.request.mode === 'navigate') {
    event.respondWith(receiveShare(event.request)); return;
  }
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !files.includes(url.pathname)) return;
  const cache = caches.open(cacheName);
  const cached = cache.then(store => store.match(url.pathname,{ignoreVary:true}));
  const refresh = () => fetch(event.request,{cache:'no-cache',signal:AbortSignal.timeout(6000)});
  // Navigation can pick up a changed route directory (CSP) only from this exact shell release.
  if (event.request.mode === 'navigate') event.waitUntil(cached.then(async hit => {
    if (!hit) return;
    const response = await refresh();
    if (response.ok && 'replica-shell-'+response.headers.get('X-Replica-Shell') === cacheName)
      await (await cache).put(url.pathname,response);
  }).catch(() => {}));
  event.respondWith(cached.then(hit => hit || refresh()).catch(() => Response.error()));
});

// ── 推送 ─────────────────────────────────────────────────────────────
// iOS 把 PWA 切到后台后会挂起整个 JS，页面里的 Notification 也随之停；
// 只有 Service Worker 的 push 事件还活着，所以「关了页面也能收到」全靠这一段。
self.addEventListener('push', event => {
  let payload = { title: 'DSH Mobile', body: '', sessionId: '' };
  try { if (event.data) payload = { ...payload, ...event.data.json() }; } catch { payload.body = event.data ? event.data.text() : ''; }
  const sessionId = /^session-[\w-]{1,100}$/.test(payload.sessionId || '') ? payload.sessionId : '';
  const target = new URL('/m/', self.location.origin);
  if (sessionId) target.searchParams.set('session', sessionId);
  event.waitUntil(self.registration.showNotification(payload.title || 'DSH Mobile', {
    body: payload.body || '会话有新动态',
    tag: payload.tag || 'dsh-reply',
    renotify: true,
    data: { sessionId },
    navigate: target.href,
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const sessionId = event.notification.data?.sessionId || '';
  const target = new URL('/m/', self.location.origin);
  if (/^session-[\w-]{1,100}$/.test(sessionId)) target.searchParams.set('session', sessionId);
  event.waitUntil((async () => {
    // Older engines dispatch notificationclick instead of following the native navigate URL.
    // Finish the write before foregrounding the app so a suspended window can recover the tap.
    if (target.search) {
      try {
        const key = '/m/notification-open/' + Date.now() + '-' + crypto.randomUUID();
        await (await caches.open('replica-notification-opens')).put(key, new Response(sessionId));
      } catch { /* Keep opening the requested conversation if storage is unavailable. */ }
    }
    const windows = (await self.clients.matchAll({ type:'window', includeUncontrolled:true })).filter(client => {
      const url = new URL(client.url);
      return url.origin === self.location.origin && ['/m/', '/m/index.html'].includes(url.pathname);
    });
    const client = windows.find(win=>win.focused) || windows.find(win=>win.visibilityState === 'visible') || windows[0];
    if (client) {
      try { await client.focus(); client.postMessage({ kind:'push-open', sessionId }); return; } catch {}
    }
    await self.clients.openWindow(target.href);
  })());
});
