// Tawelty staff portal offline helper (scope: /staff/).
// Change VERSION whenever you upload new staff files.
const VERSION = 'v8.7.0';
const CACHE = 'tawelty-staff-' + VERSION;
const PRECACHE = ['./', './index.html', './index_ar.html', './manifest.json', './css/staff.css', '../css/site.css', '../img/logo.png', '../img/logo-mark.png',
    './js/staff.js', './js/i18n.js', './js/remember.js', './js/sw-register.js'];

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
