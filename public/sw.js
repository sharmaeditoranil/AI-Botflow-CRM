// ============================================================
// Aibotflow PWA Service Worker & Web Push Handler
// ============================================================

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(clients.claim());
});

function updateAppBadge(count) {
  const safe = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  try {
    if (safe > 0 && self.navigator && typeof self.navigator.setAppBadge === 'function') {
      return self.navigator.setAppBadge(safe).catch(() => {});
    }
    if (safe === 0 && self.navigator && typeof self.navigator.clearAppBadge === 'function') {
      return self.navigator.clearAppBadge().catch(() => {});
    }
  } catch (e) {
    // Badging API not supported on this platform
  }
  return Promise.resolve();
}

// Message channel from the web app to sync/clear PWA app icon badge
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SET_APP_BADGE') {
    event.waitUntil(updateAppBadge(event.data.count));
  }
});

// Push notification received
self.addEventListener('push', (event) => {
  let data = {
    title: 'Aibotflow — New WhatsApp Message',
    body: 'You have a new customer conversation waiting in your inbox.',
    icon: '/brand/app-icon-192.png',
    badge: '/brand/app-icon-64.png',
    url: '/inbox',
    unreadCount: null,
  };

  if (event.data) {
    try {
      const payload = event.data.json();
      data = { ...data, ...payload };
    } catch (e) {
      data.body = event.data.text();
    }
  }

  const tasks = [
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: data.icon || '/brand/app-icon-192.png',
      badge: data.badge || '/brand/app-icon-64.png',
      vibrate: [200, 100, 200],
      data: { url: data.url || '/inbox' },
    }),
  ];

  if (typeof data.unreadCount === 'number') {
    tasks.push(updateAppBadge(data.unreadCount));
  } else if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
    // At least indicate a badge dot when push arrives in background
    tasks.push(self.navigator.setAppBadge().catch(() => {}));
  }

  event.waitUntil(Promise.all(tasks));
});

// User clicked on the push notification
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const targetUrl = (event.notification.data && event.notification.data.url) || '/inbox';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      // Check if there is already a window open with this app
      for (const client of windowClients) {
        if (client.url.includes(targetUrl) && 'focus' in client) {
          return client.focus();
        }
      }
      // If not open, open a new window
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
