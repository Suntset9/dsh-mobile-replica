// Preserve the scope, active document and push subscription while a complete shell is staged.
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
