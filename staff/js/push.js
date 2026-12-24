// Notifications on this device for new booking requests, also when the phone is locked
// or another app is open. The sending is done by _firebase/functions.
import { app, db } from '../../js/fb-app.js';
import { doc, setDoc, deleteDoc, serverTimestamp } from '../../js/fb-firestore.js';
import { sha256Hex } from '../../js/utils.js';

const PREF = 'tawelty_staff_push', ID = 'tawelty_staff_push_id';
const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* storage blocked */ } };

const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

// 'on', 'off', 'blocked' (refused in the browser), 'install' (iPhone: add to the
// Home Screen first) or 'none' (this browser can't do it).
export function pushState() {
    if (isApple && !isInstalled) return 'install';
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'none';
    if (Notification.permission === 'denied') return 'blocked';
    return Notification.permission === 'granted' && read(PREF) === 'on' ? 'on' : 'off';
}
export const hidePrompt = () => write(PREF, 'later');
export const promptHidden = () => read(PREF) === 'later';

async function register(email, lang, test) {
    const { getMessaging, getToken } = await import('../../js/fb-messaging.js');
    const reg = await navigator.serviceWorker.ready;
    const token = await getToken(getMessaging(app), { serviceWorkerRegistration: reg });
    if (!token) throw new Error('no token');
    const id = await sha256Hex(token), old = read(ID);
    await setDoc(doc(db, 'staff_devices', id), { email, token, lang, updatedAt: serverTimestamp(), ...(test ? { testAt: serverTimestamp() } : {}) }, { merge: true });
    if (old && old !== id) deleteDoc(doc(db, 'staff_devices', old)).catch(() => {});
    write(ID, id);
}

// Call straight from a tap: iPhones only show the question then.
export async function turnOn(email, lang) {
    if (await Notification.requestPermission() !== 'granted') return false;
    await register(email, lang, true);
    write(PREF, 'on');
    return true;
}
export const sendTest = (email, lang) => register(email, lang, true);
// At every sign-in: the browser can replace a device's address, and the language may differ.
export const refresh = async (email, lang) => { if (pushState() === 'on') await register(email, lang, false); };

// Before signing out, so a shared phone stops getting this restaurant's requests.
// forget: false keeps the choice, and the next sign-in turns it on again.
export async function removeDevice(forget) {
    const id = read(ID);
    if (forget) write(PREF, 'later');
    if (!id) return;
    write(ID, null);
    await deleteDoc(doc(db, 'staff_devices', id));
}
// Clears notifications that have been seen in the app.
export async function clearShown() {
    try { (await (await navigator.serviceWorker.getRegistration())?.getNotifications() || []).forEach(n => n.close()); } catch { /* not supported */ }
}
