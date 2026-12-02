/*
 * Service worker for the Wings 86 List.
 * Shows the manager's restock alerts and opens the list when one is tapped.
 * Paths are relative to this file, so it works under /wings_86_list/.
 */

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {};

  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }

  // iPhones require every push to show a notification.
  event.waitUntil(
    self.registration.showNotification(data.title || 'Wings 86 List', {
      body: data.body || 'The restocking list was updated.',
      icon: 'icons/icon-192.png',
      badge: 'icons/icon-192.png',
      tag: data.tag || 'wings-86-list',
      renotify: true,
      data: { url: data.url || self.registration.scope },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const url = event.notification.data?.url || self.registration.scope;

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windows) {
        if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
          return client.focus();
        }
      }

      return self.clients.openWindow(url);
    })()
  );
});
