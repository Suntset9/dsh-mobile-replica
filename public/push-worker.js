// A separate scope per paired computer keeps each computer's push key on its host.
importScripts('/m/push-events.js?v=0.24.11');
self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
