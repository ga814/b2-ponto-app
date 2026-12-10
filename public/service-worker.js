const CACHE_NAME = 'b2-ponto-v11';
const urlsToCache = [
  '/',
  '/index.html',
  '/js/gestao_escalas_recesso.js?v=10',
  '/manifest.json',
  '/icon-b2-192.png',
  '/icon-b2-512.png',
  '/apple-touch-icon-b2.png',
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
  // Nunca faz cache de chamadas de API, anexos ou SSE
  if (url.includes('/api/')) {
    return;
  }

  // Stale-While-Revalidate: abre instantaneamente pelo cache e atualiza em segundo plano
  if (event.request.method === 'GET') {
    event.respondWith(
      caches.match(event.request).then((cachedResponse) => {
        const networkFetch = fetch(event.request)
          .then((response) => {
            if (response && response.status === 200 && response.type === 'basic') {
              const responseClone = response.clone();
              caches.open(CACHE_NAME).then((cache) => {
                cache.put(event.request, responseClone).catch(() => {});
              });
            }
            return response;
          })
          .catch(() => cachedResponse);

        return cachedResponse || networkFetch;
      })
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
    icon: '/icon-b2-192.png',
    badge: '/icon-b2-192.png',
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
