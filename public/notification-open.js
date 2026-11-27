// The browser may resume the old window, start a new one, or do both while the app is loading.
const valid = value => typeof value === 'string' && /^session-[\w-]{1,100}$/.test(value);
const cacheName = 'replica-notification-opens';
const prefix = '/m/notification-open/';

function linkedSession() {
  const url = new URL(location.href);
  const id = url.searchParams.get('session') || new URLSearchParams(url.hash.slice(1)).get('session');
  return valid(id) ? id : '';
}
function clearLink(session) {
  const url = new URL(location.href);
  if (url.searchParams.get('session') === session) url.searchParams.delete('session');
  const hash = new URLSearchParams(url.hash.slice(1));
  if (hash.get('session') === session) { hash.delete('session'); url.hash = hash.toString(); }
  if (url.href !== location.href) history.replaceState(history.state, '', url);
}

export function notificationOpen({ selectSession, refresh }) {
  let pending = linkedSession(), receipt = '', applied = '', revision = 0;
  function apply() {
    if (!pending || !selectSession(pending)) return false;
    clearLink(pending);
    if (receipt) {
      const key = receipt;
      applied = key;
      void caches.open(cacheName).then(cache => cache.delete(key)).catch(() => {});
    }
    pending = ''; receipt = '';
    return true;
  }
  async function sync({ message, reload = true } = {}) {
    if (document.hidden && !message) return;
    const here = ++revision;
    const link = linkedSession();
    let clicked = '', key = '';
    try {
      const cache = await caches.open(cacheName);
      const keys = (await cache.keys()).map(req=>new URL(req.url).pathname).filter(path=>path.startsWith(prefix)).sort().reverse();
      const newest = keys[0];
      const age = newest ? Date.now() - Number(newest.slice(prefix.length).split('-')[0]) : NaN;
      if (age >= 0 && age < 15 * 60 * 1000) {
        const saved = await cache.match(newest);
        if (saved) { clicked = await saved.text(); key = newest; }
      }
      await Promise.all(keys.filter(path=>path !== key).map(path=>cache.delete(path)));
    } catch { /* The navigation URL and live message also work with storage unavailable. */ }
    if (here !== revision) return;
    const next = valid(message) ? message : link || (key !== applied && valid(clicked) ? clicked : '');
    if (next) { pending = next; receipt = key; }
    if (pending && !apply() && reload) await refresh();
  }
  return {apply, sync, pending:()=>!!pending};
}
