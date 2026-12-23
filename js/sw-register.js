// Installs Tawelty's offline helper (sw.js). It only handles Tawelty's own files,
// so the staff portal (/staff/) and other apps on this domain (like /calendar/)
// keep their own offline setup.
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js', { scope: './' }).catch((e) => console.warn('Service worker not installed', e));
    });
}
