// Installs the staff portal's offline helper (staff/sw.js), limited to /staff/.
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js', { scope: './' })
            // v8.6 tried notifications for a day: end them on phones where they were turned on.
            .then(reg => reg.pushManager?.getSubscription()).then(sub => sub?.unsubscribe())
            .catch((e) => console.warn('Staff service worker not installed', e));
    });
}
