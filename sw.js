// Shows Joshua's notifications. It keeps no copies of pages or chats.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let n = {}; try { n = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(n.title || 'Joshua', { body: n.body || 'Joshua has something for you.', tag: n.tag || 'joshua', renotify: true, icon: 'icon-192.png?v=2', data: { chat: n.chat || '', view: n.view === 'camera' ? 'camera' : '' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close(); const chat = /^[a-f0-9]{12}$/.test(e.notification.data?.chat || '') ? e.notification.data.chat : '', view = e.notification.data?.view || '';
  e.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find(c => c.url.startsWith(self.registration.scope));
    if (open) { await open.focus(); if (chat || view) open.postMessage({ chat, view }); } else await self.clients.openWindow('./' + (chat ? '?chat=' + chat : view ? '?view=' + view : ''));
  })());
});
