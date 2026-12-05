const cacheName = 'replica-shell-0.24.20';
importScripts('/m/push-events.js?v=0.24.18');
const files = ['/m/', '/m/chat-entry.js', '/m/admin-workspace.js', '/m/admin-chat-client.js', '/m/admin-chat-policy.js', '/m/chat-layout.js', '/m/chat-content.js', '/m/chat-photos.js', '/m/app.js', '/m/computers.html', '/m/computers.js', '/m/computers.css', '/m/computer-fleet.js', '/m/notification-path.js', '/m/text-input.js', '/m/child-view.js', '/m/client.js', '/m/markdown.js',
  '/m/markdown-controls.js', '/m/model-picker.js', '/m/session-modes.js', '/m/effort-slider.js', '/m/message-tools.js', '/m/mobile-ui.js', '/m/workspace-picker.js', '/m/operations.js', '/m/review-tools.js', '/m/references.js', '/m/more-tools.js', '/m/archive.js', '/m/outbox.js', '/m/phone-delivery.js', '/m/notification-open.js', '/m/history.js', '/m/offline-history.js', '/m/share-import.js', '/m/sidebar-folds.js', '/m/interactions.js', '/m/heal.js', '/m/bridge.js', '/m/protocol.js', '/m/computer-routes.js', '/m/socket-stream.js', '/m/pair-camera.js', '/m/qr-reader.js', '/m/style.css', '/m/app.webmanifest', '/m/icon-192.png', '/m/icon-512.png',
  '/m/whale.svg', '/m/chatgpt-app.png', '/m/apple-touch-icon.png', '/m/whale-badge.png', '/m/paired-computers.js', '/m/push-registration.js', '/m/push-worker.js', '/m/push-events.js', '/m/codex-thread-tools.js', '/m/codex-form.js', '/m/codex-queue.js', '/m/queue-composer.js', '/m/codex-queue.css','/m/codex-tools.js', '/m/codex-message.js', '/m/codex-transcript.js', '/m/codex-command.js'];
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
self.addEventListener('message', event => {
  if (event.data?.kind === 'push-worker-version') event.ports[0]?.postMessage(cacheName.slice('replica-shell-'.length));
  if (event.data?.kind === 'apply-shell-update') event.waitUntil(self.skipWaiting());
});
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
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  const landing = event.request.mode === 'navigate' && url.pathname.match(/^\/m\/open\/(session-[\w-]{1,100})$/);
  const asset = landing ? '/m/' : url.pathname;
  if (!files.includes(asset)) return;
  const cache = caches.open(cacheName);
  const captured = landing ? saveClick(landing[1],url.searchParams.get('computer')).catch(() => {}) : Promise.resolve();
  const cached = cache.then(store => store.match(asset,{ignoreVary:true}));
  const refresh = () => fetch(event.request,{cache:'no-cache',signal:AbortSignal.timeout(6000)});
  // Navigation can pick up a changed route directory (CSP) only from this exact shell release.
  if (event.request.mode === 'navigate' && !landing && !url.search) event.waitUntil(cached.then(async hit => {
    if (!hit) return;
    const response = await refresh();
    if (response.ok && 'replica-shell-'+response.headers.get('X-Replica-Shell') === cacheName)
      await (await cache).put(url.pathname,response);
  }).catch(() => {}));
  event.respondWith(captured.then(() => cached).then(hit => hit || refresh()).catch(() => Response.error()));
});
