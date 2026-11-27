// Reuse this scope's registration so a shell update preserves its push subscription.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/m/sw.js', { scope: '/m/', updateViaCache: 'none' }).catch(() => {});
}
