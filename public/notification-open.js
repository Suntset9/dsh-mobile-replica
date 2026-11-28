// The browser may resume the old window, start a new one, or do both while the app is loading.
import { notificationSession } from './notification-path.js';
const valid = value => typeof value === 'string' && /^session-[\w-]{1,100}$/.test(value);
const cacheName = 'replica-notification-opens';
const prefix = '/m/notification-open/';
const shownCache = 'replica-notification-shown';
const shownPrefix = '/m/notification-shown/';

function linkedSession() {
  const url = new URL(location.href);
  const id = notificationSession(url.pathname) ||
    url.searchParams.get('session') || new URLSearchParams(url.hash.slice(1)).get('session');
  return valid(id) ? id : '';
}
function clearLink(session) {
  const url = new URL(location.href);
  if (url.pathname === '/m/open/' + session) url.pathname = '/m/';
  if (url.searchParams.get('session') === session) url.searchParams.delete('session');
  const hash = new URLSearchParams(url.hash.slice(1));
  if (hash.get('session') === session) { hash.delete('session'); url.hash = hash.toString(); }
  if (url.href !== location.href) history.replaceState(history.state, '', url);
}

export function notificationOpen({ selectSession, refresh, showRecovery }) {
  let pending = linkedSession(), receipt = '', applied = '', revision = 0;
  let recovery = null;
  async function shown() {
    const cache = await caches.open(shownCache);
    const keys = (await cache.keys()).filter(key => new URL(key.url).pathname.startsWith(shownPrefix));
    const rows = await Promise.all(keys.map(async key => {
      const response = await cache.match(key);
      const row = response && await response.json();
      if (!row || !valid(row.sessionId) || !(row.at > Date.now() - 3600000)) { await cache.delete(key); return; }
      return {...row, key:key.url};
    }));
    return rows.filter(Boolean).sort((a,b) => b.at - a.at);
  }
  function clearShown(session) {
    if (recovery?.sessionId === session) { recovery = null; showRecovery(null); }
    void shown().then(async rows => {
      const cache = await caches.open(shownCache);
      await Promise.all(rows.filter(row => row.sessionId === session).map(row => cache.delete(row.key)));
    }).catch(() => {});
  }
  function apply() {
    if (!pending || !selectSession(pending)) return false;
    clearLink(pending);
    clearShown(pending);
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
    const explicit = valid(message) ? message : link;
    if (explicit) { pending = explicit; receipt = ''; }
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
    const next = explicit || pending || (key !== applied && valid(clicked) ? clicked : '');
    if (next) {
      // An explicit tap supersedes an earlier leftover receipt, even when it names another chat.
      pending = next; receipt = key;
      if (!apply() && reload) await refresh();
      return;
    }
    // A notification which was only shown is never proof of a tap. Let the user choose if iOS
    // resumed the start URL without delivering either the navigation or the click event.
    const rows = await shown().catch(() => []);
    if (here !== revision) return;
    recovery = rows[0] || null;
    showRecovery(recovery);
  }
  function dismiss() {
    if (recovery) clearShown(recovery.sessionId);
  }
  return {apply, sync, dismiss, pending:()=>!!pending};
}
