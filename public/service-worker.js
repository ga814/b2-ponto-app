const CACHE_NAME = 'b2-ponto-v3';
const urlsToCache = [
  '/',
  '/index.html',
  '/manifest.json?v=20261201',
  '/icon-192.png?v=20261201',
  '/icon-512.png?v=20261201',
  '/apple-touch-icon.png?v=20261201',
  '/logo_icone.png',
  '/logo_vertical.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(urlsToCache).catch(() => {});
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE_NAME) {
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url;
  // Nunca faz cache de chamadas de API ou SSE
  if (url.includes('/api/')) {
    return;
  }

  // Network-first para garantir atualização automática imediata após deploy
  if (event.request.method === 'GET') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const responseClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseClone).catch(() => {});
            });
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
  }
});

// Receber notificações Push em segundo plano (Celular / Desktop PWA)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'B2 Ponto',
    body: 'Você tem uma nova notificação no sistema de ponto.',
    tag: 'b2-ponto-notif',
    url: '/'
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch (e) {
      payload.body = event.data.text();
    }
  }

  const options = {
    body: payload.body,
    icon: '/icon-192.png?v=20261201',
    badge: '/icon-192.png?v=20261201',
    tag: payload.tag || 'b2-ponto-notif',
    renotify: true,
    vibrate: [200, 100, 200],
    requireInteraction: payload.requireInteraction !== false,
    data: { url: payload.url || '/' }
  };

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

// Ao clicar na notificação, abre ou foca o app
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
