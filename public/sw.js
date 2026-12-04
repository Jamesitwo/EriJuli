// Service Worker: la app abre rápido y funciona sin conexión en modo lectura
const CACHE = 'erijuli-v26';
const SHELL = ['/fonts/figtree.woff2', '/fonts/bricolage-grotesque.woff2', '/css/app.css', '/css/controles.css', '/js/app.js', '/js/controles.js', '/js/ux.js', '/css/ux.css', '/js/features.js', '/css/features.css', '/js/animaciones.js', '/css/animaciones.css', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    // Navigation preload: el celular pide la página mientras el service worker termina de despertar
    (self.registration.navigationPreload ? self.registration.navigationPreload.enable().catch(() => {}) : Promise.resolve())
      .then(() => caches.keys())
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Páginas: red primero, caché como respaldo (modo sin conexión)
  if (req.mode === 'navigate') {
    e.respondWith(
      Promise.resolve(e.preloadResponse).then((pre) => pre || fetch(req))
        .then((res) => {
          // Copia para usar sin conexión (nunca lo marcado como privado, p. ej. los correos)
          if (res.ok && !/no-store/.test(res.headers.get('Cache-Control') || '')) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match('/')))
    );
    return;
  }

  // Solo archivos estáticos van por la caché; los datos (listas, exportes…) siempre a la red
  if (!/^\/(css|js|fonts)\/|\.(svg|png|webmanifest|woff2)$/.test(url.pathname)) return;

  // Con versión (?v=) o fuentes: no cambian, se sirven de la caché sin volver a pedirlos
  if (url.search.includes('v=') || url.pathname.startsWith('/fonts/')) {
    e.respondWith(caches.match(req).then((cached) => cached || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    })));
    return;
  }

  // Resto de estáticos: caché primero y se actualiza por detrás
  e.respondWith(
    caches.match(req).then((cached) => {
      const fetched = fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      }).catch(() => cached);
      return cached || fetched;
    })
  );
});

// Notificaciones en el celular
self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(data.title || 'EriJuli', {
    body: data.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: data.url || '/' },
    lang: 'es',
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ('focus' in c) { c.navigate(url); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
