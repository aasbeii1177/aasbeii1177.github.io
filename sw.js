// Tawelty public site offline helper.
// Change VERSION whenever you upload new files, so phones fetch the new ones.
const VERSION = 'v8.5.0';
const CACHE = 'tawelty-site-' + VERSION;

// Tawelty's own files. Requests for anything else (the staff portal, /calendar/,
// other apps on taweltysy.com, Firebase) are left alone.
const OWN = [
    '/', '/index.html', '/index_ar.html', '/privacy.html', '/privacy_ar.html', '/admin.html',
    '/manifest.json', '/manifest_ar.json', '/logo.jpeg',
];
const OWN_DIRS = ['/css/', '/js/', '/img/'];
const PRECACHE = [
    './', './index.html', './index_ar.html', './manifest.json', './manifest_ar.json',
    './css/site.css',
    './js/app.js', './js/i18n.js', './js/utils.js', './js/time.js', './js/countries.js',
    './js/booking-core.js', './js/fb-app.js', './js/fb-firestore.js', './js/lang.js', './js/sw-register.js', './js/track.js',
    './img/hero-damascus.webp', './img/placeholder.svg', './img/icon-192.png',
    './img/logo.png', './img/logo-mark.png',
];

const isOwn = (url) => {
    if (url.origin !== self.location.origin) return false;
    return OWN.includes(url.pathname) || OWN_DIRS.some(d => url.pathname.startsWith(d));
};

self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)).catch(() => {}));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            // Only remove Tawelty's own old caches ('tawelty-site-…' and the old
            // 'tawelty-stable-…'). Other apps' caches on this domain are left alone.
            .then(keys => Promise.all(keys
                .filter(k => (k.startsWith('tawelty-site-') || k.startsWith('tawelty-stable-')) && k !== CACHE)
                .map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

// Network first (checking with the server so new uploads show at once), and the
// saved copy when there is no connection.
self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (!isOwn(url)) return;
    event.respondWith(
        fetch(req, { cache: 'no-cache' })
            .then((res) => {
                if (res.ok && res.type === 'basic') {
                    const copy = res.clone();
                    caches.open(CACHE).then(c => c.put(req, copy));
                }
                return res;
            })
            .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
    );
});
