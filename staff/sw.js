// Tawelty staff portal offline helper (scope: /staff/).
// Change VERSION whenever you upload new staff files.
const VERSION = 'v8.6.0';
const CACHE = 'tawelty-staff-' + VERSION;
const PRECACHE = ['./', './index.html', './index_ar.html', './manifest.json', './css/staff.css', '../css/site.css', '../img/logo.png', '../img/logo-mark.png',
    './js/staff.js', './js/i18n.js', './js/push.js', './js/sw-register.js'];

self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)).catch(() => {}));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            // Only the staff portal's own old caches; other apps on this domain keep theirs.
            .then(keys => Promise.all(keys.filter(k => k.startsWith('tawelty-staff-') && k !== CACHE).map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    // Only the staff portal's files and the shared Tawelty code it loads.
    const own = url.origin === self.location.origin &&
        (url.pathname.startsWith('/staff/') || url.pathname.startsWith('/js/') || url.pathname.startsWith('/css/') || url.pathname.startsWith('/img/'));
    if (!own) return;
    event.respondWith(
        fetch(req, { cache: 'no-cache' })
            .then((res) => {
                if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
                return res;
            })
            .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
    );
});

// ── NOTIFICATIONS ── sent by _firebase/functions when a guest asks for a table.
// They show even when the phone is locked or the portal is closed.
self.addEventListener('push', (event) => {
    let d = {};
    try { const j = event.data.json(); d = j.data || j; } catch { /* no readable content */ }
    event.waitUntil((async () => {
        const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        // The portal rings by itself when it is on the screen.
        const watching = pages.some(p => p.visibilityState === 'visible' && new URL(p.url).pathname.startsWith('/staff/'));
        await self.registration.showNotification(d.title || 'Tawelty', {
            body: d.body || '', tag: d.id || 'tawelty', renotify: true, requireInteraction: d.type === 'booking',
            icon: '/img/icon-192.png', lang: d.lang || 'en', dir: d.lang === 'ar' ? 'rtl' : 'ltr',
            ...(watching ? { silent: true } : { vibrate: [500, 200, 500, 200, 500] }),
        });
    })());
});
self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil((async () => {
        const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const open = pages.find(p => new URL(p.url).pathname.startsWith('/staff/'));
        if (open) { open.postMessage('see-requests'); return open.focus(); }
        return self.clients.openWindow('/staff/index.html');
    })());
});
