// Installs the staff portal's offline helper (staff/sw.js), limited to /staff/.
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js', { scope: './' }).catch((e) => console.warn('Staff service worker not installed', e));
    });
}
