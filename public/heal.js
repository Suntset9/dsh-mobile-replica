// Preserve the scope, active document and push subscription while a complete shell is staged.
if (location.pathname === '/admin/chat') {
  const target = new URLSearchParams(location.hash.slice(1));
  if (target.has('computer') && target.get('mode') !== 'paired')
    history.replaceState(history.state, '', '/admin/conversation' + location.search + location.hash);
}
if (location.pathname === '/admin/conversation') {
  document.documentElement.dataset.chatAccess = 'admin';
} else if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/m/sw.js',{scope:'/m/',updateViaCache:'none'}).then(registration => {
    if (registration.active) registration.update().catch(() => {});
    let checked = Date.now();
    const check = () => {
      if (document.hidden || Date.now()-checked < 3600000) return;
      checked = Date.now();
      registration.update().catch(() => {});
    };
    document.addEventListener('visibilitychange',check);
    window.addEventListener('pageshow',check);
  }).catch(() => {});
}
