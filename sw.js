// Shows Joshua's notifications. It keeps no copies of pages or chats.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let n = {}; try { n = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(n.title || 'Joshua', { body: n.body || 'Joshua has something for you.', tag: n.tag || 'joshua', renotify: true, icon: 'icon-192.png?v=2', data: { chat: n.chat || '' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close(); const chat = /^[a-f0-9]{12}$/.test(e.notification.data?.chat || '') ? e.notification.data.chat : '';
  e.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find(c => c.url.startsWith(self.registration.scope));
    if (open) { await open.focus(); if (chat) open.postMessage({ chat }); } else await self.clients.openWindow('./' + (chat ? '?chat=' + chat : ''));
  })());
});
