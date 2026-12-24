// Remembers this device's choices (language, screen, table question).
// They are kept in IndexedDB. localStorage is only a second copy: it is small, shared by
// every app on taweltysy.com, and Android can close the app before it is written.
const NAME = 'tawelty-staff', STORE = 'choices';
const known = new Map();
let db = null;

const open = () => new Promise((resolve, reject) => {
    const r = indexedDB.open(NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = r.onblocked = () => reject(r.error);
});
async function load() {
    db = await open();
    await new Promise((resolve, reject) => {
        const r = db.transaction(STORE).objectStore(STORE).openCursor();
        r.onsuccess = () => { const c = r.result; if (!c) return resolve(); known.set(c.key, c.value); c.continue(); };
        r.onerror = () => reject(r.error);
    });
}
// Never hold the page back if the storage doesn't answer.
await Promise.race([load().catch((e) => console.warn('Choices not loaded', e)), new Promise(r => setTimeout(r, 1500))]);

export function recall(key) {
    if (known.has(key)) return known.get(key);
    try { return localStorage.getItem(key); } catch { return null; }
}
export function remember(key, value) {
    known.set(key, value);
    try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* full or blocked */ }
    try { if (db) db.transaction(STORE, 'readwrite', { durability: 'strict' }).objectStore(STORE).put(value, key); } catch (e) { console.warn('Choice not saved', e); }
}
