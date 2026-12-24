// Tawelty staff portal (staff/index.html and staff/index_ar.html).
// Views: Today (new requests, arriving, seated), Calendar, Waitlist, Venue.
import { app, db, ADMIN_EMAIL } from '../../js/fb-app.js';
import { getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged } from '../../js/fb-auth.js';
import {
    collection, doc, getDoc, updateDoc, addDoc, query, where, onSnapshot, getDocs, deleteDoc, serverTimestamp
} from '../../js/fb-firestore.js';
import { getStorage, ref, uploadBytes, getDownloadURL } from '../../js/fb-storage.js';
import { damascusNow, damascusDateStr, addDays } from '../../js/time.js';
import { esc, bgUrl, waLink, digitsOnly, formatDate, formatTime12, bindActions, $ } from '../../js/utils.js';
import { syncBookings, clearOrphanSlots } from '../../js/sync.js';
import { venueSettings, indexToTime, timeToIndex, realSlot, nightOf, currentNight, nightNote } from '../../js/booking-core.js';
import { STAFF_STRINGS } from './i18n.js';
import { pushState, turnOn, sendTest, refresh, removeDevice, hidePrompt, promptHidden, clearShown } from './push.js';

const LANG = document.documentElement.lang === 'ar' ? 'ar' : 'en';

// The language picked on this device is remembered. The installed app always starts
// on the English page, so an Arabic choice moves on to the Arabic one.
const LANG_KEY = 'tawelty_staff_lang';
try { if (LANG === 'en' && localStorage.getItem(LANG_KEY) === 'ar') location.replace('index_ar.html'); } catch { /* storage blocked */ }
document.querySelectorAll('[data-lang]').forEach(a => a.addEventListener('click', () => {
    try { localStorage.setItem(LANG_KEY, a.dataset.lang); } catch { /* storage blocked */ }
}));
const S = STAFF_STRINGS[LANG];
const t = (key, vars = {}) => String(S[key] ?? STAFF_STRINGS.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
const sep = LANG === 'ar' ? '، ' : ', ';

const auth = getAuth(app);
const storage = getStorage(app);

const st = {
    restaurant: '',       // restaurant name (bookings are linked by name)
    restaurantAr: '',
    email: '',            // who is signed in
    resId: null,          // restaurants/{id}
    res: null,            // restaurant document
    set: null,            // opening hours, seats and tables, with defaults
    raw: [],              // [{ id, ...data }] from the live listener, exactly as saved
    bookings: [],         // the same, with date and time put under the night they belong to
    waitlist: [],
    view: 'tonight', tab: '', calMode: 'upcoming', calDay: '', venueTab: 'blocks',
    open: new Set(),      // bookings whose "More" buttons are showing
    unsubscribe: [],
    explicitLogin: false,
    blockType: 'full', blockSlots: new Set(),
    gallery: [], menuImages: [],
    lastSweep: 0,
};

// ── TONIGHT ──
// A place open until 2 AM is still working "today" at 1 AM. In this file, date and
// time always mean the night and its clock ("25:00" = 1 AM). They are turned back
// into the true calendar date with realSlot() when something is saved.
const tonight = () => currentNight(st.set || venueSettings({}), 1).date;
const nowMinutes = () => currentNight(st.set || venueSettings({}), 1).minutes;
const underNight = (x) => (x.date && x.time ? { ...x, ...nightOf(x.date, x.time, st.set) } : x);

// ── WORDS ──
function guestsText(n, lang = LANG) {
    n = Number(n) || 0;
    if (lang === 'en') return n === 1 ? '1 guest' : `${n} guests`;
    if (n === 1) return 'ضيف واحد';
    if (n === 2) return 'ضيفان';
    return n <= 10 ? `${n} ضيوف` : `${n} ضيفاً`;
}
const timeText = (time) => formatTime12(time, LANG);
function dayText(date, opts = { weekday: 'long', day: 'numeric', month: 'long' }) {
    const today = tonight();
    if (date === today) return t('today');
    if (date === addDays(today, 1)) return t('tomorrow');
    return formatDate(date, LANG, opts);
}
const toMinutes = (time) => { const [h, m] = String(time).split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const byWhen = (a, b) => (a.date === b.date ? toMinutes(a.time) - toMinutes(b.time) : String(a.date).localeCompare(String(b.date)));

// Phone numbers are kept as digits with the country code. 0912… typed by staff
// becomes 963912…, so visits booked online and by phone count together.
function normalPhone(raw) {
    let d = digitsOnly(raw);
    if (!d) return '';
    if (d.startsWith('00')) d = d.slice(2);
    else if (d.startsWith('0')) d = '963' + d.slice(1);
    else if (/^9\d{8}$/.test(d)) d = '963' + d;
    return d;
}
// Walk-ins saved without a name read naturally in both languages.
const nameOf = (b) => (!b.name || ['Walk-in', 'زبون حاضر'].includes(b.name) ? t('walkIn') : b.name);
// Keeps an Arabic name in one piece inside an English sentence, and the other way round.
const apart = (s) => `\u2068${s}\u2069`;
const hasPhone = (b) => !!digitsOnly(b.phone);

// ── MESSAGES ──
let toastTimer;
function notify(text, action = null) {
    const el = $('toast');
    el.textContent = '';
    const span = document.createElement('span');
    span.textContent = text;
    el.appendChild(span);
    if (action) {
        const b = document.createElement(action.href ? 'a' : 'button');
        if (action.href) { b.href = action.href; b.target = '_blank'; b.rel = 'noopener'; } else b.type = 'button';
        b.textContent = action.label;
        b.addEventListener('click', () => { el.classList.remove('on'); if (action.run) action.run(); });
        el.appendChild(b);
    }
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), action ? 9000 : 4500);
}
const failed = (e) => { console.error(e); notify(t('error', { msg: e.message })); };

// Phones sometimes block a window that opens after saving. If so, offer a button.
function openWhatsApp(phone, message) {
    const url = waLink(phone, message);
    let win = null;
    try { win = window.open(url, '_blank'); } catch { /* blocked */ }
    if (!win) notify(t('waBlocked'), { label: t('openWa'), href: url });
    return !!win;
}

// ── ALERT SOUND ── made in the browser, so it works without loading a file.
let audio = null;
function unlockSound() {
    try {
        audio = audio || new (window.AudioContext || window.webkitAudioContext)();
        if (audio.state !== 'running') audio.resume();
    } catch { /* no sound on this device */ }
}
function chime() {
    unlockSound();
    if (!audio) return;
    [[880, 0], [1175, 0.18], [880, 0.6], [1175, 0.78]].forEach(([hz, at]) => {
        const o = audio.createOscillator(), g = audio.createGain(), start = audio.currentTime + at;
        o.frequency.value = hz;
        g.gain.setValueAtTime(0.0001, start);
        g.gain.exponentialRampToValueAtTime(0.5, start + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, start + 0.45);
        o.connect(g).connect(audio.destination);
        o.start(start);
        o.stop(start + 0.5);
    });
}
document.addEventListener('pointerdown', () => { unlockSound(); setTimeout(showSoundOff, 300); });

// Browsers keep a page silent until someone touches it. Say so, instead of missing requests.
function showSoundOff() {
    $('sound-off').hidden = $('dashboard-view').hidden || !!(audio && audio.state === 'running');
}

// ── NEW REQUEST ALERT ──
// Rings every few seconds until someone opens the request or it is answered. After
// that, a request for tonight still waiting for an answer rings once every 5 minutes.
const RING_EVERY = 4000, REMIND_EVERY = 5 * 60000;
const ringing = new Set();   // booking ids nobody has looked at yet
let ringTimer = null, lastRing = 0;

function ring() {
    lastRing = Date.now();
    chime();
    if ('vibrate' in navigator) navigator.vibrate([300, 150, 300]);
}
function showAlert() {
    // Answered, or cancelled by the guest: nothing left to ring for.
    ringing.forEach(id => { const b = findBooking(id); if (!b || b.archived || b.status !== 'Pending') ringing.delete(id); });
    const list = [...ringing].map(findBooking).sort(byWhen);
    $('alert-bar').hidden = !list.length;
    if (list.length === 1) {
        const b = list[0];
        $('alert-text').textContent = t('newRequest', { name: apart(nameOf(b)), guests: guestsText(b.persons) }) + sep + dayText(b.date, { weekday: 'short', day: 'numeric', month: 'short' }) + sep + timeText(b.time);
    } else if (list.length) $('alert-text').textContent = t('newRequests', { n: list.length });
    if (list.length && !ringTimer) { ring(); ringTimer = setInterval(ring, RING_EVERY); }
    if (!list.length && ringTimer) { clearInterval(ringTimer); ringTimer = null; }
}
function seeAlert() {
    ringing.clear();
    showAlert();
    closeSheet();
    closeTable();
    st.tab = 'new';
    setView('tonight');
    renderToday();
}
function remind() {
    if ($('dashboard-view').hidden || ringTimer || Date.now() - lastRing < REMIND_EVERY) return;
    const waiting = group('new').filter(b => b.date === tonight());
    if (!waiting.length) return;
    ring();
    notify(t('stillWaiting', { n: waiting.length }));
}

// ── NOTIFICATIONS ── (locked phone, or another app open; see push.js)
function showPush() {
    const state = pushState();
    $('push-bar').hidden = state === 'on' || state === 'none' || state === 'blocked' || promptHidden();
    $('push-text').textContent = t(state === 'install' ? 'pushInstall' : 'pushWhy');
    $('push-on').hidden = state === 'install';
    $('push-status').textContent = t({ on: 'pushIsOn', off: 'pushWhy', blocked: 'pushBlocked', install: 'pushInstall', none: 'pushNone' }[state]);
    $('push-toggle').hidden = !['on', 'off'].includes(state);
    $('push-toggle').textContent = t(state === 'on' ? 'pushOff' : 'pushOn');
    $('push-test').hidden = state !== 'on';
}
async function pushDo(work, done) {
    const buttons = ['push-on', 'push-toggle', 'push-test'].map($);
    buttons.forEach(b => { b.disabled = true; });
    try {
        const ok = await work();
        notify(t(ok === false ? 'pushBlocked' : done));
    } catch (e) {
        console.error(e);
        notify(t(e.code === 'permission-denied' ? 'pushRules' : 'pushFailed', { msg: e.message }));
    } finally { buttons.forEach(b => { b.disabled = false; }); showPush(); }
}
const pushOn = () => pushDo(() => turnOn(st.email, LANG), 'pushTestSent');
const pushTest = () => pushDo(() => sendTest(st.email, LANG), 'pushTestSent');
const pushToggle = () => (pushState() === 'on' ? pushDo(() => removeDevice(true), 'pushTurnedOff') : pushOn());
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', (e) => { if (e.data === 'see-requests' && !$('dashboard-view').hidden) seeAlert(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !$('dashboard-view').hidden) clearShown(); });

// ── DEVICE SETTINGS ── (on unless switched off on this device)
const setting = (k) => { try { return localStorage.getItem(`tawelty_staff_${k}`) !== 'off'; } catch { return true; } };
function saveSetting(k, on) { try { localStorage.setItem(`tawelty_staff_${k}`, on ? 'on' : 'off'); } catch { /* storage blocked */ } }

// Keeps the screen on. The browser drops this when the page is hidden, so ask again.
let wakeLock = null;
async function keepScreenOn() {
    if (!('wakeLock' in navigator)) return;
    const want = setting('screen') && !$('dashboard-view').hidden && document.visibilityState === 'visible';
    try {
        if (want && !wakeLock) {
            wakeLock = await navigator.wakeLock.request('screen');
            wakeLock.addEventListener('release', () => { wakeLock = null; });
        } else if (!setting('screen') && wakeLock) await wakeLock.release();
    } catch { wakeLock = null; /* low battery, for example */ }
}
document.addEventListener('visibilitychange', keepScreenOn);

// ── SIGN IN ──
function login(e) {
    e.preventDefault();
    const raw = $('email').value.trim().toLowerCase().replace(/\s+/g, '_');
    if (!raw || !$('password').value) return;
    unlockSound();
    st.explicitLogin = true;
    $('login-msg').hidden = true;
    $('login-btn').textContent = t('signingIn');
    signInWithEmailAndPassword(auth, raw.includes('@') ? raw : `${raw}@tawelty.com`, $('password').value).catch(() => {
        st.explicitLogin = false;
        showLogin(t('loginFailed'));
    });
}
function showLogin(msg = '') {
    $('login-view').hidden = false;
    $('dashboard-view').hidden = true;
    $('login-btn').textContent = t('signIn');
    if (msg) { $('login-msg').textContent = msg; $('login-msg').hidden = false; }
}
function logout() {
    // Signed out, this device gets no alerts, so a slip of the finger is worth a question.
    if (!confirm(t('confirmOut'))) return;
    st.unsubscribe.forEach(f => f());
    // This device must stop getting the restaurant's requests. Don't wait long if offline.
    Promise.race([removeDevice(false).catch(() => {}), new Promise(r => setTimeout(r, 3000))])
        .then(() => signOut(auth)).then(() => window.location.reload());
}

onAuthStateChanged(auth, async (user) => {
    if (!user) return showLogin();
    try {
        const managerSnap = await getDoc(doc(db, 'managers', user.email));
        if (!managerSnap.exists()) {
            if (user.email === ADMIN_EMAIL && st.explicitLogin) { window.location.href = '../admin.html'; return; }
            await signOut(auth);
            return showLogin(user.email === ADMIN_EMAIL ? '' : t('noAccess'));
        }
        st.restaurant = managerSnap.data().restaurant;
        st.email = user.email;
        $('account-name').textContent = managerSnap.data().username || user.email.replace('@tawelty.com', '');
        await loadResDoc();
        st.restaurantAr = (st.res && st.res.nameAr) || st.restaurant;
        $('manager-title').textContent = LANG === 'ar' ? st.restaurantAr : st.restaurant;
        showPaused();
        $('login-view').hidden = true;
        $('dashboard-view').hidden = false;
        ['new', 'arriving', 'seated'].forEach(k => { $(`list-${k}`).innerHTML = `<p class="none">${esc(t('loading'))}</p>`; });
        listen();
        tick();
        unlockSound();
        showPush();
        clearShown();
        refresh(user.email, LANG).catch(e => console.warn('Notifications not refreshed', e));
        setTimeout(showSoundOff, 800);
        keepScreenOn();
    } catch (e) {
        console.error(e);
        await signOut(auth);
        showLogin(t('error', { msg: e.message }));
    }
});

async function loadResDoc() {
    if (!st.restaurant) return;
    const snap = await getDocs(query(collection(db, 'restaurants'), where('name', '==', st.restaurant)));
    if (!snap.empty) { st.resId = snap.docs[0].id; st.res = snap.docs[0].data(); }
    st.set = venueSettings(st.res || {});
}

// ── LIVE BOOKINGS ──
function listen() {
    let first = true;
    st.unsubscribe.push(onSnapshot(query(collection(db, 'reservations'), where('restaurant', '==', st.restaurant)), (snapshot) => {
        st.raw = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        st.bookings = st.raw.map(underNight);
        if (first) st.tab = group('new').length ? 'new' : 'arriving';
        renderAll();
        if (!first) {
            snapshot.docChanges().forEach((change) => {
                const d = change.doc.data();
                if (change.type !== 'added' || d.archived || d.source === 'Manager' || d.status !== 'Pending') return;
                ringing.add(change.doc.id);
            });
        }
        showAlert();
        first = false;
        runSync();
    }, (e) => { console.error(e); notify(t('offline')); }));

    st.unsubscribe.push(onSnapshot(query(collection(db, 'waitlist'), where('restaurant', '==', st.restaurant)), (snap) => {
        st.waitlist = snap.docs.map(d => underNight({ id: d.id, ...d.data() })).filter(w => w.date >= tonight()).sort(byWhen);
        renderWaitlist();
        badge('waitlist', st.waitlist.length);
    }, (e) => console.error(e)));
}

// Keeps the public availability (slots) and reviews in step with the bookings.
let syncing = false, syncAgain = false;
async function runSync() {
    if (syncing) { syncAgain = true; return; }
    syncing = true;
    try {
        const bookings = st.raw.map(({ id, ...data }) => ({ id, data }));
        await syncBookings(bookings);
        // Every 30 minutes, clear holds left by half-finished online bookings.
        if (Date.now() - st.lastSweep > 30 * 60 * 1000) {
            st.lastSweep = Date.now();
            await clearOrphanSlots(st.restaurant, bookings);
        }
    } catch (e) {
        console.warn('Sync error', e);
    } finally {
        syncing = false;
        if (syncAgain) { syncAgain = false; setTimeout(runSync, 500); }
    }
}

// Visit history, worked out from this restaurant's own bookings.
function historyFor(b) {
    const out = { cancels: 0, noShows: 0, visits: 0 };
    const phone = normalPhone(b.phone);
    if (!phone) return out;
    const today = tonight(), cutoff = addDays(today, -90);
    st.bookings.forEach(x => {
        if (x.id === b.id || normalPhone(x.phone) !== phone) return;
        if (!x.archived && (['Seated', 'Finished'].includes(x.status) || (x.status === 'Accepted' && x.date < today))) out.visits++;
        if (x.date >= cutoff) {
            if (x.status === 'No-Show') out.noShows++;
            else if (x.archived === true && x.cancelledBy === 'guest') out.cancels++;
        }
    });
    return out;
}

// Seats already promised while this booking would be sitting.
function seatsDuring(b) {
    const from = toMinutes(b.time), to = from + (Number(b.duration) || 3) * 60;
    let n = 0;
    st.bookings.forEach(x => {
        if (x.id === b.id || x.archived || x.date !== b.date || !['Accepted', 'Seated'].includes(x.status)) return;
        const s = toMinutes(x.time);
        if (s < to && s + (Number(x.duration) || 3) * 60 > from) n += parseInt(x.persons, 10) || 0;
    });
    return n;
}

// ── TOP BAR ──
function badge(view, n) { const el = $(`dot-${view}`); el.hidden = !n; el.textContent = n; }

function tick() {
    $('clock').textContent = `${formatDate(damascusDateStr(), LANG, LANG === 'ar' ? { day: 'numeric', month: 'long' } : undefined)}${sep}${timeText(`${damascusNow().getUTCHours()}:${damascusNow().getUTCMinutes()}`)}`;
    if (!st.set) return;
    let guests = 0, tables = 0;
    const today = tonight(), now = nowMinutes();
    st.bookings.forEach(b => {
        if (b.archived) return;
        const persons = parseInt(b.persons, 10) || 0;
        const start = toMinutes(b.time);
        const here = b.status === 'Seated' && b.date >= addDays(today, -1);
        const due = b.status === 'Accepted' && b.date === today && now >= start && now < start + (Number(b.duration) || 3) * 60;
        if (here || due) { guests += persons; tables += tableParts(b.table).length || Math.ceil(persons / 4); }
    });
    $('live-seats').textContent = t('seatsNow', { n: guests, max: st.set.capacity });
    $('live-tables').textContent = t('tablesNow', { n: tables, max: st.set.tables });
    $('meter').style.width = `${Math.min(100, (guests / (st.set.capacity || 1)) * 100)}%`;
    $('meter').classList.toggle('full', guests >= st.set.capacity);
}

function showPaused() {
    const on = !!(st.res && (st.res.closedDates || []).includes(tonight()));
    $('btn-pause').textContent = t(on ? 'reopen' : 'pause');
    $('paused-note').hidden = !on;
}

async function togglePause() {
    if (!st.resId) return notify(t('notLoaded'));
    const btn = $('btn-pause');
    btn.disabled = true;
    try {
        const today = tonight();
        let closedDates = (await getDoc(doc(db, 'restaurants', st.resId))).data().closedDates || [];
        const on = closedDates.includes(today);
        if (!on && !confirm(t('confirmPause'))) return;
        closedDates = on ? closedDates.filter(d => d !== today) : [...closedDates, today];
        await updateDoc(doc(db, 'restaurants', st.resId), { closedDates });
        st.res.closedDates = closedDates;
        notify(t(on ? 'reopened' : 'paused'));
        showPaused();
        renderBlocks();
    } catch (e) { failed(e); } finally { btn.disabled = false; }
}

// ── TODAY ──
function group(k) {
    const today = tonight();
    const test = {
        new: (b) => b.status === 'Pending' && b.date >= today,
        arriving: (b) => b.status === 'Accepted' && b.date === today,
        seated: (b) => b.status === 'Seated',
    }[k];
    return st.bookings.filter(b => !b.archived && test(b)).sort(byWhen);
}

function renderAll() {
    renderToday();
    if (st.view === 'calendar') renderCalendar();
    tick();
}

function renderToday() {
    ['new', 'arriving', 'seated'].forEach(k => {
        const items = group(k);
        const guests = items.reduce((n, b) => n + (parseInt(b.persons, 10) || 0), 0);
        $(`n-${k}`).textContent = items.length;
        $(`w-${k}`).textContent = k === 'new' ? items.length : `${items.length} · ${guestsText(guests)}`;
        $(`col-${k}`).classList.toggle('on', st.tab === k);
        const tab = document.querySelector(`.count[data-tab="${k}"]`);
        tab.classList.toggle('on', st.tab === k);
        tab.classList.toggle('hot', k === 'new' && items.length > 0 && st.tab !== k);
        tab.setAttribute('aria-pressed', String(st.tab === k));
        $(`list-${k}`).innerHTML = items.length ? items.map(b => card(b)).join('')
            : `<p class="none">${esc(t({ new: 'noneNew', arriving: 'noneArriving', seated: 'noneSeated' }[k]))}</p>`;
    });
    const n = group('new').length;
    badge('tonight', n);
    document.title = `${n ? `(${n}) ` : ''}${st.restaurant || 'Tawelty Staff'}`;
}

const STATUS = {
    Pending: ['sPending', 'vip'], Accepted: ['sAccepted', 'ok'], Seated: ['sSeated', 'ok'], Finished: ['sFinished', ''],
    'No-Show': ['sNoShow', 'bad'], Declined: ['sDeclined', ''], Cancelled: ['sCancelled', ''],
};

// ── TABLES ──
// "7" is one table, "7+8" is two joined tables. Names such as "Terrace 2" work too.
const tableParts = (v) => String(v || '').split(/[+,،&]/).map(x => x.trim().toLowerCase()).filter(Boolean);

// Tables in use while this booking would be sitting: table → { text, busy }.
function tablesInUse(b) {
    const from = toMinutes(b.time), to = from + (Number(b.duration) || 3) * 60, today = tonight();
    const use = new Map();
    st.bookings.forEach(x => {
        if (x.id === b.id || x.archived || !x.table) return;
        const seated = x.status === 'Seated' && b.date === today && x.date >= addDays(today, -1);
        const s = toMinutes(x.time);
        const due = x.status === 'Accepted' && x.date === b.date && s < to && s + (Number(x.duration) || 3) * 60 > from;
        if (!seated && !due) return;
        tableParts(x.table).forEach(p => {
            if (seated || !use.has(p)) use.set(p, { name: nameOf(x), text: seated ? nameOf(x) : t('tableFrom', { time: timeText(x.time) }), busy: seated });
        });
    });
    return use;
}

let tableFor = null;   // { id, seat }: seat = also mark the guests as seated
function openTable(id, seat = false) {
    const b = findBooking(id);
    if (!b) return;
    tableFor = { id, seat };
    const use = tablesInUse(b), mine = tableParts(b.table);
    const count = Math.min(60, Math.max(0, Math.round(st.set.tables || 0)));
    $('table-for').textContent = `${apart(nameOf(b))}${sep}${guestsText(b.persons)}${sep}${timeText(b.time)}`;
    $('table-grid').innerHTML = Array.from({ length: count }, (_, i) => String(i + 1)).map(n => {
        const u = use.get(n), on = mine.includes(n);
        return `<button type="button" class="${on ? 'on' : u ? (u.busy ? 'busy' : 'due') : ''}" data-action="pickTable" data-table="${n}" aria-pressed="${on}"><b>${n}</b>${u ? `<span>${esc(u.text)}</span>` : ''}</button>`;
    }).join('');
    $('table-other').value = mine.length === 1 && Number(mine[0]) >= 1 && Number(mine[0]) <= count ? '' : b.table || '';
    $('table-none').textContent = t(seat ? 'seatNoTable' : 'noTable');
    $('table-none').hidden = !seat && !b.table;
    lastFocus = document.activeElement;
    $('table-modal').style.display = 'block';
    $('table-modal').scrollTop = 0;
    document.body.classList.add('modal-open');
}
function closeTable() {
    tableFor = null;
    $('table-modal').style.display = 'none';
    document.body.classList.remove('modal-open');
}
async function useTable(table) {
    if (!tableFor) return;
    const { id, seat } = tableFor, b = findBooking(id);
    if (!b) return closeTable();
    const use = tablesInUse(b), clash = tableParts(table).find(p => use.has(p));
    if (clash && !confirm(t('tableTaken', { table: clash, name: use.get(clash).name }))) return;
    closeTable();
    if (seat) return setStatus(id, 'Seated', table);
    try {
        await updateDoc(doc(db, 'reservations', id), { table });
        notify(table ? t('tableSaved', { name: nameOf(b), table }) : t('tableCleared'));
    } catch (e) { failed(e); }
}

function card(b, { showStatus = false } = {}) {
    const today = tonight();
    const id = esc(b.id);
    const off = b.archived || b.status === 'Declined';
    const start = toMinutes(b.time), now = nowMinutes();

    let when = '';
    if (!showStatus && b.status === 'Pending') when = dayText(b.date, { weekday: 'short', day: 'numeric', month: 'short' });
    else if (b.status === 'Accepted' && b.date === today && !off) {
        if (now >= start + 5) when = t('late', { n: now - start });
        else if (start - now <= 60) when = t('inMin', { n: Math.max(0, start - now) });
    } else if (b.status === 'Seated') when = t('until', { time: timeText(indexToTime(timeToIndex(b.time) + Math.round((Number(b.duration) || 3) * 2))) });

    const h = off ? { visits: 0, noShows: 0, cancels: 0 } : historyFor(b);
    const tags = [];
    if (showStatus) {
        const [key, cls] = off ? [b.cancelledBy === 'guest' ? 'sGuest' : b.status === 'Declined' ? 'sDeclined' : 'sCancelled', ''] : (STATUS[b.status] || ['sPending', '']);
        tags.push([t(key), cls]);
    }
    if (h.visits >= ((st.res && st.res.vipThreshold) || 3)) tags.push([t('vip', { n: h.visits }), 'vip']);
    else if (h.visits) tags.push([h.visits === 1 ? t('oneVisit') : t('visits', { n: h.visits }), '']);
    if (h.noShows) tags.push([h.noShows === 1 ? t('oneNoShow') : t('noShows', { n: h.noShows }), 'bad']);
    if (h.cancels >= 3) tags.push([t('cancels', { n: h.cancels }), 'bad']);
    if (b.isReviewed) tags.push([t('rated', { n: Number(b.rating) || 0 }), 'vip']);

    // Is there room? Shown while deciding on a request.
    let room = '';
    if (b.status === 'Pending' && !off && st.set) {
        const n = seatsDuring(b), over = n + (parseInt(b.persons, 10) || 0) > st.set.capacity;
        room = `<p class="${over ? 'warn' : ''}">${esc(t(over ? 'over' : 'room', { n, max: st.set.capacity }))}</p>`;
    }

    const btn = (cls, status, label) => `<button type="button" class="btn ${cls}" data-action="status" data-id="${id}" data-status="${status}">${esc(label)}</button>`;
    let main = '';
    if (!off) {
        if (b.status === 'Pending') main = btn('btn-gold big', 'Accepted', t('accept')) + btn('btn-quiet', 'Declined', t('decline'));
        else if (b.status === 'Accepted' && b.date === today) main = btn('btn-dark big', 'Seated', t('seat')) + btn('btn-quiet', 'No-Show', t('noShow'));
        else if (b.status === 'Accepted' && b.date < today) main = btn('btn-quiet', 'Finished', t('came')) + btn('btn-quiet', 'No-Show', t('noShow'));
        else if (b.status === 'Seated') main = btn('btn-dark big', 'Finished', t('finish'));
    }
    const extra = [];
    if (hasPhone(b)) {
        extra.push(`<a class="btn btn-quiet" href="tel:${digitsOnly(b.phone).startsWith('0') ? '' : '+'}${digitsOnly(b.phone)}">${esc(t('call'))}</a>`);
        if (!off && b.status === 'Accepted' && b.date >= today) extra.push(`<button type="button" class="btn btn-quiet" data-action="reminder" data-id="${id}">${esc(t('reminder'))}</button>`);
        if (!off && b.date < today && ['Accepted', 'Seated', 'Finished'].includes(b.status) && !b.isReviewed) extra.push(`<button type="button" class="btn btn-quiet" data-action="askReview" data-id="${id}">${esc(t('askReview'))}</button>`);
    }
    if (!off) {
        extra.push(`<button type="button" class="btn btn-quiet" data-action="editBooking" data-id="${id}">${esc(t('edit'))}</button>`);
        if (['Pending', 'Accepted'].includes(b.status)) extra.push(`<button type="button" class="btn danger" data-action="archive" data-id="${id}">${esc(t('cancel'))}</button>`);
    }
    const isOpen = st.open.has(b.id);
    const dots = extra.length ? `<button type="button" class="btn btn-quiet ${main ? 'dots' : ''}" data-action="toggleMore" data-id="${id}" aria-expanded="${isOpen}" aria-label="${esc(t('more'))}">${main ? '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3.4"/></svg>' : esc(t('more'))}</button>` : '';
    const from = b.source === 'Manager' ? t('byStaff') : b.source === 'Waitlist' ? t('viaWaitlist') : '';

    return `
    <article class="bk ${off ? 'dim' : ''}">
        <div class="bk-top"><h3>${esc(nameOf(b))}</h3><div class="bk-time">${esc(timeText(b.time))}${when ? `<small>${esc(when)}</small>` : ''}</div></div>
        <p class="strong">${esc(guestsText(b.persons))}${hasPhone(b) ? `${sep}<span dir="ltr">${esc(b.phone)}</span>` : ''}</p>
        ${from && showStatus ? `<p>${esc(from)}</p>` : ''}
        ${!off && ['Accepted', 'Seated'].includes(b.status) && b.date >= addDays(today, -1) ? `<button type="button" class="tbl ${b.table ? 'set' : ''}" data-action="openTable" data-id="${id}">${esc(b.table ? t('table', { table: b.table }) : t('addTable'))}</button>` : b.table ? `<p class="strong">${esc(t('table', { table: b.table }))}</p>` : ''}
        ${room}
        ${tags.length ? `<div class="tags">${tags.map(([l, c]) => `<span class="tag ${c}">${esc(l)}</span>`).join('')}</div>` : ''}
        ${b.note ? `<p class="note">${esc(b.note)}</p>` : ''}
        ${b.isReviewed && b.reviewText ? `<p class="note">${esc(b.reviewText)}</p>` : ''}
        ${main || dots ? `<div class="acts">${main}${dots}</div>` : ''}
        ${isOpen && extra.length ? `<div class="more">${extra.join('')}</div>` : ''}
    </article>`;
}

// ── CALENDAR ──
function renderCalendar() {
    const today = tonight();
    const q = $('booking-search').value.trim().toLowerCase();
    const live = st.bookings.filter(b => !b.archived && b.status !== 'Declined');
    document.querySelectorAll('#cal-modes .chip').forEach(c => c.classList.toggle('active', !q && c.dataset.mode === st.calMode));
    $('cal-days').hidden = !!q || st.calMode !== 'upcoming';

    const perDay = {};
    live.forEach(b => { perDay[b.date] = (perDay[b.date] || 0) + 1; });
    const closed = (st.res && st.res.closedDates) || [];
    let strip = '';
    for (let i = 0; i < 21; i++) {
        const d = addDays(today, i);
        const sub = closed.includes(d) ? t('closedDay') : perDay[d] || '–';
        strip += `<button type="button" class="pick ${st.calDay === d ? 'selected' : ''}" data-action="calDay" data-date="${d}" aria-pressed="${st.calDay === d}"><span>${esc(i < 2 ? dayText(d) : formatDate(d, LANG, { weekday: 'short' }))}</span><b>${Number(d.slice(8))}</b><span>${esc(sub)}</span></button>`;
    }
    const keep = $('strip').scrollLeft;
    $('strip').innerHTML = strip;
    $('strip').scrollLeft = keep;

    let items;
    if (q) {
        const qd = digitsOnly(q).replace(/^0+/, '');
        items = st.bookings.filter(b => [b.name, b.phone, b.note, b.table && t('table', { table: b.table })].some(v => String(v || '').toLowerCase().includes(q)) || (qd.length >= 4 && digitsOnly(b.phone).includes(qd)));
    } else if (st.calMode === 'past') items = live.filter(b => b.date < today);
    else if (st.calMode === 'cancelled') items = st.bookings.filter(b => b.archived || b.status === 'Declined');
    else items = live.filter(b => (st.calDay ? b.date === st.calDay : b.date >= today));
    const newestFirst = q || st.calMode !== 'upcoming';
    items.sort((a, b) => (newestFirst && a.date !== b.date ? String(b.date).localeCompare(String(a.date)) : byWhen(a, b)));

    let html = '', last = null;
    items.slice(0, 200).forEach(b => {
        if (b.date !== last) {
            const all = items.filter(x => x.date === b.date);
            const guests = all.reduce((n, x) => n + (parseInt(x.persons, 10) || 0), 0);
            html += `<h2 class="day-head" style="font-family:inherit;">${esc(dayText(b.date))}<span>${esc((all.length === 1 ? t('nBooking') : t('nBookings', { n: all.length })) + sep + guestsText(guests))}</span></h2>`;
            last = b.date;
        }
        html += card(b, { showStatus: true });
    });
    $('list-calendar').innerHTML = html || `<p class="none">${esc(q ? t('noneSearch', { q }) : t('noneCalendar'))}</p>`;
}

// ── CHANGING A BOOKING ──
const findBooking = (id) => st.bookings.find(b => b.id === id);

// Private link the guest uses to see, cancel or review their booking.
function bookingLink(b) {
    const url = new URL(b.lang === 'ar' ? '../index_ar.html' : '../', location.href);
    url.search = `?booking=${b.id}`;
    return url.href;
}
// The facts every WhatsApp message needs, in both languages.
const facts = (b) => ({
    ar: st.restaurantAr || st.restaurant, link: bookingLink(b),
    en1: `${formatDate(b.date, 'en', { weekday: 'long', day: 'numeric', month: 'long' })} at ${formatTime12(b.time, 'en')}${nightNote(b.date, b.time, 'en')}`,
    ar1: `${formatDate(b.date, 'ar', { weekday: 'long', day: 'numeric', month: 'long' })} الساعة ${formatTime12(b.time, 'ar')}${nightNote(b.date, b.time, 'ar')}`,
    gEn: guestsText(b.persons, 'en'), gAr: guestsText(b.persons, 'ar'),
});
const acceptedMsg = (b) => { const f = facts(b); return `Hello ${b.name}, your booking at ${st.restaurant} is CONFIRMED ✅\n${f.en1}, ${f.gEn}.\nSee or cancel it: ${f.link}\n\nمرحباً ${b.name}، تم تأكيد حجزك في ${f.ar} ✅\n${f.ar1}، ${f.gAr}.\nلعرض الحجز أو إلغائه: ${f.link}`; };
const declinedMsg = (b) => { const f = facts(b); return `Hello ${b.name}, we're sorry, ${st.restaurant} can't take your booking for ${f.en1}. We hope to welcome you another time.\n\nمرحباً ${b.name}، نعتذر، لا يستطيع ${f.ar} استقبال حجزك ${f.ar1}. نتمنى أن نستقبلك في وقت آخر.`; };
const reminderMsg = (b) => { const f = facts(b); return `Hi ${b.name}, a reminder of your booking at ${st.restaurant}: ${f.en1}, ${f.gEn}. We look forward to seeing you!\nYour booking: ${f.link}\n\nمرحباً ${b.name}، نذكرك بحجزك في ${f.ar}: ${f.ar1}، ${f.gAr}. نتطلع لرؤيتك!\nحجزك: ${f.link}`; };
const reviewMsg = (b) => { const f = facts(b); return `Hi ${b.name}, thank you for visiting ${st.restaurant}! We'd love to hear how it was: ${f.link}\n\nمرحباً ${b.name}، شكراً لزيارتك ${f.ar}! يسعدنا سماع رأيك: ${f.link}`; };

async function setStatus(id, status, table) {
    const b = findBooking(id);
    if (!b) return;
    // Seating asks for the table first, unless it's known or this device doesn't use them.
    if (status === 'Seated' && table === undefined && !b.table && setting('table')) return openTable(id, true);
    if (status === 'Declined' && !confirm(t('confirmDecline'))) return;
    const before = { status: b.status, ...(table ? { table: b.table || '' } : {}) };
    st.open.delete(id);
    try {
        await updateDoc(doc(db, 'reservations', id), { status, ...(table ? { table } : {}) });
        const name = nameOf(b);
        if (status === 'Accepted' || status === 'Declined') {
            const text = t(status === 'Accepted' ? 'didAccept' : 'didDecline', { name });
            if (!hasPhone(b) || openWhatsApp(b.phone, status === 'Accepted' ? acceptedMsg(b) : declinedMsg(b))) notify(text);
            return;
        }
        // Seat, Finish and No-show act at once; a slip can be undone.
        notify(table ? t('didSeatAt', { name, table }) : t({ Seated: 'didSeat', Finished: 'didFinish', 'No-Show': 'didNoShow' }[status], { name }), {
            label: t('undo'),
            run: () => updateDoc(doc(db, 'reservations', id), before).then(() => notify(t('undone')), failed),
        });
    } catch (e) { failed(e); }
}

async function archive(id) {
    if (!confirm(t('confirmCancel'))) return;
    st.open.delete(id);
    try {
        await updateDoc(doc(db, 'reservations', id), { archived: true });
        notify(t('cancelled'), { label: t('undo'), run: () => updateDoc(doc(db, 'reservations', id), { archived: false }).then(() => notify(t('undone')), failed) });
    } catch (e) { failed(e); }
}

// ── NEW / EDIT BOOKING ──
let editing = null;
let lastFocus = null;

async function openSheet(id) {
    const b = id ? findBooking(id) : null;
    editing = b ? b.id : null;
    $('modal-title').textContent = t(b ? 'editBooking' : 'newBooking');
    $('m-save').textContent = t('saveBooking');
    $('m-save').disabled = false;
    $('m-when').hidden = false;
    $('m-duration-row').hidden = false;
    $('m-now-row').hidden = !!b;
    $('m-now').checked = false;
    $('m-name').value = b ? b.name || '' : '';
    $('m-phone').value = b && hasPhone(b) ? b.phone : '';
    $('m-guests').value = b ? b.persons || 2 : 2;
    $('m-table').value = b ? b.table || '' : '';
    $('m-duration').value = b ? b.duration || 3 : (st.set ? st.set.duration : 3);
    $('m-date').min = b && b.date < tonight() ? b.date : tonight();
    $('m-date').value = b ? b.date : (st.view === 'calendar' && st.calDay) || tonight();
    fillTimes(b ? b.time : '');
    lastFocus = document.activeElement;
    $('booking-modal').style.display = 'block';
    $('booking-modal').scrollTop = 0;
    document.body.classList.add('modal-open');
    updateHint();
}
function closeSheet() {
    $('booking-modal').style.display = 'none';
    document.body.classList.remove('modal-open');
    if (lastFocus && lastFocus.isConnected) lastFocus.focus({ preventScroll: true });
}

// Staff can book any time from opening to closing.
const lastIndex = (s) => Math.min(Math.round(s.close * 2), Math.round(s.open * 2) + 47);
const timeOption = (x) => timeText(x) + (timeToIndex(x) >= 48 ? ` (${t('afterMidnight')})` : '');
function fillTimes(selected = '') {
    const s = st.set || venueSettings({});
    const times = [];
    for (let i = Math.round(s.open * 2); i <= lastIndex(s); i++) times.push(indexToTime(i));
    let pick = selected;
    if (!pick) {
        // Start at the current half hour today, otherwise 8 PM.
        const nowIdx = Math.floor(nowMinutes() / 30);
        const idx = $('m-date').value === tonight() ? nowIdx : 40;
        pick = times.find(x => timeToIndex(x) >= idx) || times[times.length - 1] || indexToTime(nowIdx);
    }
    if (!times.includes(pick)) { times.push(pick); times.sort((a, b) => toMinutes(a) - toMinutes(b)); }
    $('m-time').innerHTML = times.map(x => `<option value="${esc(x)}">${esc(timeOption(x))}</option>`).join('');
    $('m-time').value = pick;
}

function seatNowChanged() {
    const now = $('m-now').checked;
    $('m-when').hidden = now;
    if (now) { $('m-date').value = tonight(); fillTimes(indexToTime(Math.floor(nowMinutes() / 30))); }
    updateHint();
}

function updateHint() {
    const el = $('m-hint');
    const persons = parseInt($('m-guests').value, 10) || 0;
    if (!st.set || !$('m-date').value) { el.textContent = ''; return; }
    const n = seatsDuring({ id: editing, date: $('m-date').value, time: $('m-time').value, duration: $('m-duration').value });
    const over = n + persons > st.set.capacity;
    el.textContent = t(over ? 'over' : 'room', { n, max: st.set.capacity });
    el.style.color = over ? 'var(--red)' : '';
}

async function saveBooking() {
    const persons = parseInt($('m-guests').value, 10);
    if (!(persons >= 1 && persons <= 50)) return notify(t('badGuests'));
    const typed = $('m-phone').value.trim();
    const phone = normalPhone(typed);
    if (typed && (phone.length < 7 || phone.length > 16)) return notify(t('badPhone'));
    const data = { name: $('m-name').value.trim() || t('walkIn'), phone: phone || 'N/A', persons };
    const table = $('m-table').value.trim();
    if (table || (editing && (findBooking(editing) || {}).table)) data.table = table;
    Object.assign(data, { date: $('m-date').value, time: $('m-time').value, duration: Math.max(0.5, Math.min(8, Number($('m-duration').value) || 3)) });
    if (!data.date || !data.time) return notify(t('needDate'));
    Object.assign(data, realSlot(data.date, data.time));
    const btn = $('m-save');
    btn.disabled = true;
    btn.textContent = t('saving');
    try {
        if (editing) await updateDoc(doc(db, 'reservations', editing), data);
        else {
            await addDoc(collection(db, 'reservations'), {
                ...data, restaurant: st.restaurant, status: $('m-now').checked ? 'Seated' : 'Accepted', source: 'Manager', lang: LANG,
                createdAt: serverTimestamp(),
            });
            if (st.view === 'tonight') { st.tab = $('m-now').checked ? 'seated' : 'arriving'; renderToday(); }
        }
        closeSheet();
        notify(t('saved'));
    } catch (e) { failed(e); btn.disabled = false; btn.textContent = t('saveBooking'); }
}

// ── VIEWS ──
function setView(view) {
    st.view = view;
    ['tonight', 'calendar', 'waitlist', 'venue'].forEach(v => { $(`view-${v}`).hidden = v !== view; });
    document.querySelectorAll('.nav-tab').forEach(b => {
        b.classList.toggle('active', b.dataset.nav === view);
        if (b.dataset.nav === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    document.body.classList.toggle('venue-view', view === 'venue');
    if (view === 'calendar') renderCalendar();
    if (view === 'venue') setVenueTab(st.venueTab);
    window.scrollTo(0, 0);
}

async function setVenueTab(tab) {
    st.venueTab = tab;
    document.querySelectorAll('#venue-tabs .chip').forEach(c => c.classList.toggle('active', c.dataset.tab === tab));
    const bar = $('venue-tabs'), chip = bar.querySelector('.active');
    bar.scrollLeft += chip.getBoundingClientRect().left + chip.offsetWidth / 2 - bar.getBoundingClientRect().left - bar.clientWidth / 2;
    ['blocks', 'page', 'account'].forEach(k => { $(`venue-${k}`).hidden = k !== tab; });
    if (tab === 'account') return;
    try { await loadResDoc(); } catch (e) { return failed(e); }
    if (!st.res) return notify(t('notLoaded'));
    if (tab === 'blocks') { $('block-date').min = tonight(); renderBlocks(); renderSlotGrid(); fillLast(); }
    if (tab === 'page' && !st.pageFilled) { fillPage(); st.pageFilled = true; }   // keeps unsaved typing when switching tabs
}

// ── LAST ONLINE BOOKING ──
const LAST_CHOICES = [0, 0.5, 1, 1.5, 2, 2.5, 3, 4];
function fillLast() {
    const { open, close, lastBefore } = st.set;
    const choices = [...new Set([...LAST_CHOICES, lastBefore])].filter(h => h < close - open).sort((a, b) => a - b);
    $('hours-now').textContent = t('openNow', { from: timeText(open), to: timeText(close) });
    $('last-before').innerHTML = choices.map(h => `<option value="${h}">${esc(`${lastText(h)}${sep}${timeText(close - h)}`)}</option>`).join('');
    $('last-before').value = String(lastBefore);
}
function lastText(h) {
    if (!h) return t('atClosing');
    if (h < 1) return t('halfBefore');
    return h === 1 ? t('hourBefore') : h === 2 ? t('twoBefore') : t('hoursBefore', { n: h });
}
async function saveLast() {
    if (!st.resId) return notify(t('notLoaded'));
    const lastBefore = Number($('last-before').value);
    try {
        await updateDoc(doc(db, 'restaurants', st.resId), { lastBefore });
        st.res.lastBefore = lastBefore;
        st.set = venueSettings(st.res);
        notify(t('lastSaved', { time: timeText(st.set.close - lastBefore) }));
    } catch (e) {
        if (e.code !== 'permission-denied') return failed(e);
        console.error(e);
        notify(t('lastDenied'));
        fillLast();
    }
}

// ── BLOCKED TIMES ──
function renderSlotGrid() {
    const date = $('block-date').value;
    if (!date) { $('block-slot-grid').innerHTML = `<p class="hint" style="grid-column:1/-1;">${esc(t('pickDate'))}</p>`; return; }
    const already = (st.res && st.res.blockedSlots && st.res.blockedSlots[date]) || [];
    let html = '';
    for (let i = Math.round(st.set.open * 2); i <= lastIndex(st.set); i++) {
        const s = indexToTime(i), on = st.blockSlots.has(s);
        html += `<button type="button" class="${on ? 'on' : ''}" aria-pressed="${on}" ${already.includes(s) ? 'disabled' : ''} data-action="toggleSlot" data-slot="${s}">${esc(timeText(s))}</button>`;
    }
    $('block-slot-grid').innerHTML = html;
}

async function saveBlock() {
    const date = $('block-date').value;
    if (!date) return notify(t('pickDate'));
    if (!st.resId) return notify(t('notLoaded'));
    const nice = dayText(date);
    try {
        const fresh = (await getDoc(doc(db, 'restaurants', st.resId))).data();
        const closedDates = [...(fresh.closedDates || [])];
        const blockedSlots = { ...(fresh.blockedSlots || {}) };
        let msg;
        if (st.blockType === 'full') {
            if (closedDates.includes(date)) return notify(t('alreadyBlocked'));
            closedDates.push(date);
            delete blockedSlots[date];
            msg = t('blockedDay', { date: nice });
        } else {
            if (!st.blockSlots.size) return notify(t('pickSlot'));
            blockedSlots[date] = [...new Set([...(blockedSlots[date] || []), ...st.blockSlots])].sort((a, b) => toMinutes(a) - toMinutes(b));
            msg = t('blockedSlots', { n: st.blockSlots.size, date: nice });
        }
        await updateDoc(doc(db, 'restaurants', st.resId), { closedDates, blockedSlots });
        Object.assign(st.res, { closedDates, blockedSlots });
        const n = st.bookings.filter(b => b.date === date && !b.archived && ['Pending', 'Accepted'].includes(b.status)).length;
        notify(n && st.blockType === 'full' ? `${msg} ${t('hasBookings', { n })}` : msg);
        st.blockSlots.clear();
        $('block-date').value = '';
        renderBlocks();
        renderSlotGrid();
        showPaused();
    } catch (e) { failed(e); }
}

function renderBlocks() {
    if (!st.res) return;
    const today = tonight();
    const rows = (st.res.closedDates || []).filter(d => d >= today).map(date => ({ date, type: 'full', text: t('wholeDay') }));
    Object.entries(st.res.blockedSlots || {}).forEach(([date, list]) => {
        if (date >= today && list && list.length) rows.push({ date, type: 'slots', text: list.map(timeText).join(sep) });
    });
    rows.sort((a, b) => a.date.localeCompare(b.date));
    $('current-blocks-list').innerHTML = rows.map(r => `<div class="row"><div><b>${esc(dayText(r.date))}</b><span>${esc(r.text)}</span></div>
        <button type="button" class="btn btn-quiet" data-action="unblock" data-date="${esc(r.date)}" data-type="${r.type}">${esc(t('unblock'))}</button></div>`).join('')
        || `<p class="hint">${esc(t('noBlocks'))}</p>`;
}

async function unblock(date, type) {
    if (!confirm(t('confirmUnblock', { date: dayText(date) })) || !st.resId) return;
    try {
        const fresh = (await getDoc(doc(db, 'restaurants', st.resId))).data();
        const update = {};
        if (type === 'full') update.closedDates = (fresh.closedDates || []).filter(d => d !== date);
        else { update.blockedSlots = { ...(fresh.blockedSlots || {}) }; delete update.blockedSlots[date]; }
        await updateDoc(doc(db, 'restaurants', st.resId), update);
        Object.assign(st.res, update);
        renderBlocks();
        renderSlotGrid();
        showPaused();
    } catch (e) { failed(e); }
}

// ── RESTAURANT PAGE ──
function fillPage() {
    const r = st.res;
    $('prof-description').value = r.description || '';
    $('prof-description-ar').value = r.descriptionAr || '';
    $('prof-phone').value = r.phone || '';
    $('prof-map').value = r.mapUrl || '';
    $('prof-menu-pdf').value = r.menuPdfUrl || '';
    st.gallery = [...(r.gallery || [])];
    st.menuImages = [...(r.menuImages || [])];
    renderPhotos();
}
function renderPhotos() {
    const x = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    [['gallery-preview', st.gallery, 'gallery', 'noGallery'], ['menu-preview', st.menuImages, 'menu', 'noMenu']].forEach(([id, list, key, none]) => {
        $(id).innerHTML = list.map((img, i) => `<div class="photo" style="background-image:${bgUrl(img)}">${key === 'gallery' && i === 0 ? `<em>${esc(t('cover'))}</em>` : ''}
            <button type="button" data-action="removePhoto" data-list="${key}" data-index="${i}" aria-label="${esc(t('remove'))}">${x}</button></div>`).join('')
            || `<p class="hint" style="grid-column:1/-1;">${esc(t(none))}</p>`;
    });
}
function addUrl(inputId, list) {
    const url = $(inputId).value.trim();
    if (!url) return;
    if (!/^https:\/\//i.test(url)) return notify(t('badUrl'));
    list.push(url);
    $(inputId).value = '';
    renderPhotos();
    notify(t('unsaved'));
}

// Shrinks and crops a photo in the browser before upload.
function compressImage(file, maxWidth, quality, aspectRatio = null) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = reject;
        reader.onload = (e) => {
            const img = new Image();
            img.onerror = reject;
            img.onload = () => {
                const canvas = document.createElement('canvas');
                let sx = 0, sy = 0, sw = img.width, sh = img.height;
                if (aspectRatio) {
                    if (img.width / img.height > aspectRatio) { sw = img.height * aspectRatio; sx = (img.width - sw) / 2; }
                    else { sh = img.width / aspectRatio; sy = (img.height - sh) / 2; }
                }
                const scale = sw > maxWidth ? maxWidth / sw : 1;
                canvas.width = sw * scale;
                canvas.height = sh * scale;
                canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
                canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
            };
            img.src = e.target.result;
        };
        reader.readAsDataURL(file);
    });
}

async function uploadTo(folder, input, btnId, maxWidth, quality, ratio, list) {
    const files = [...input.files];
    input.value = '';
    if (!files.length || !st.resId) return;
    const btn = $(btnId), label = btn.textContent;
    btn.disabled = true;
    try {
        for (let i = 0; i < files.length; i++) {
            btn.textContent = t('uploading', { n: i + 1, max: files.length });
            const blob = await compressImage(files[i], maxWidth, quality, ratio);
            const safeName = files[i].name.replace(/[^\w.\-]+/g, '_').slice(-60);
            const storageRef = ref(storage, `${folder}/${st.resId}/${Date.now()}_${safeName}`);
            await uploadBytes(storageRef, blob, { contentType: 'image/jpeg' });
            list.push(await getDownloadURL(storageRef));
            renderPhotos();
        }
        notify(t('unsaved'));
    } catch (e) { console.error(e); notify(t('uploadFailed', { msg: e.message || '' })); } finally { btn.textContent = label; btn.disabled = false; }
}

async function saveProfile() {
    if (!st.resId) return notify(t('notLoaded'));
    const update = {
        description: $('prof-description').value.trim(), descriptionAr: $('prof-description-ar').value.trim(),
        phone: $('prof-phone').value.trim(), mapUrl: $('prof-map').value.trim(), menuPdfUrl: $('prof-menu-pdf').value.trim(),
        gallery: st.gallery, menuImages: st.menuImages,
    };
    if ([update.mapUrl, update.menuPdfUrl].some(u => u && !/^https?:\/\//i.test(u))) return notify(t('badUrl'));
    const btn = $('btn-save-profile');
    btn.disabled = true;
    btn.textContent = t('saving');
    try {
        await updateDoc(doc(db, 'restaurants', st.resId), update);
        Object.assign(st.res, update);
        notify(t('profileSaved'));
    } catch (e) { failed(e); } finally { btn.disabled = false; btn.textContent = t('savePage'); }
}

// ── WAITLIST ──
function renderWaitlist() {
    let html = '', last = '';
    st.waitlist.forEach(w => {
        const key = `${w.date} ${w.time}`;
        if (key !== last) {
            const n = st.waitlist.filter(x => `${x.date} ${x.time}` === key).length;
            html += `<h2 class="day-head" style="font-family:inherit;">${esc(dayText(w.date) + sep + timeText(w.time))}<span>${esc(t('waiting', { n }))}</span></h2>`;
            last = key;
        }
        const id = esc(w.id);
        html += `<article class="bk"><h3>${esc(w.name)}</h3><p class="strong">${esc(guestsText(w.persons || 2))}${sep}<span dir="ltr">${esc(w.phone)}</span></p>
            ${w.contacted ? `<div class="tags"><span class="tag ok">${esc(t('messaged'))}</span></div>` : ''}
            <div class="acts"><button type="button" class="btn btn-dark" data-action="waitBook" data-id="${id}">${esc(t('book'))}</button>
            <button type="button" class="btn btn-quiet" data-action="waitMessage" data-id="${id}">${esc(t('message'))}</button>
            <button type="button" class="btn btn-quiet" data-action="waitRemove" data-id="${id}">${esc(t('remove'))}</button></div></article>`;
    });
    $('list-waitlist').innerHTML = html || `<p class="none">${esc(t('noWaitlist'))}</p>`;
}
const findWait = (id) => st.waitlist.find(w => w.id === id);

function waitMessage(id) {
    const w = findWait(id);
    if (!w) return;
    const f = facts({ ...w, persons: w.persons || 2 });
    openWhatsApp(w.phone, `Hello ${w.name}, a table has opened up at ${st.restaurant}: ${f.en1}, ${f.gEn}. Would you like it?\n\nمرحباً ${w.name}، توفرت طاولة في ${f.ar}: ${f.ar1}، ${f.gAr}. هل ترغب بحجزها؟`);
    updateDoc(doc(db, 'waitlist', id), { contacted: true }).catch(failed);
}
async function waitRemove(id) {
    const w = findWait(id);
    if (!w || !confirm(t('removeWait', { name: w.name }))) return;
    try { await deleteDoc(doc(db, 'waitlist', id)); } catch (e) { failed(e); }
}
async function waitBook(id) {
    const w = findWait(id);
    if (!w) return;
    const persons = parseInt(w.persons, 10) || 2;
    if (!confirm(t('confirmBook', { name: w.name, when: dayText(w.date) + sep + timeText(w.time), guests: guestsText(persons) }))) return;
    try {
        const data = {
            restaurant: st.restaurant, name: w.name, phone: w.phone, date: w.date, time: w.time, persons, duration: Number(w.duration) || 2,
            status: 'Accepted', source: 'Waitlist', lang: w.lang || LANG,
        };
        const made = await addDoc(collection(db, 'reservations'), { ...data, ...realSlot(data.date, data.time), createdAt: serverTimestamp() });
        await deleteDoc(doc(db, 'waitlist', id));
        if (openWhatsApp(w.phone, acceptedMsg({ ...data, id: made.id }))) notify(t('didAccept', { name: w.name }));
    } catch (e) { failed(e); }
}

// ── WIRING ──
bindActions({
    logout,
    togglePause,
    testSound: chime,
    pushOn,
    pushTest,
    pushToggle,
    pushLater: () => { hidePrompt(); showPush(); notify(t('pushLaterSaid')); },
    seeAlert,
    openTable: (el) => openTable(el.dataset.id),
    pickTable: (el) => useTable(el.dataset.table),
    tableOther: () => { const v = $('table-other').value.trim(); if (v) useTable(v); else $('table-other').focus(); },
    tableNone: () => useTable(''),
    closeTable,
    closeTableBg: (el, e) => { if (e.target === el) closeTable(); },
    setView: (el) => setView(el.dataset.view),
    setTab: (el) => { st.tab = el.dataset.tab; renderToday(); },
    status: (el) => setStatus(el.dataset.id, el.dataset.status),
    toggleMore: (el) => { const id = el.dataset.id; if (st.open.has(id)) st.open.delete(id); else st.open.add(id); renderAll(); },
    archive: (el) => archive(el.dataset.id),
    reminder: (el) => { const b = findBooking(el.dataset.id); if (b) openWhatsApp(b.phone, reminderMsg(b)); },
    askReview: (el) => { const b = findBooking(el.dataset.id); if (b) openWhatsApp(b.phone, reviewMsg(b)); },
    openSheet: () => openSheet(),
    editBooking: (el) => openSheet(el.dataset.id),
    closeSheet,
    closeSheetBg: (el, e) => { if (e.target === el) closeSheet(); },
    qty: (el) => { $('m-guests').value = Math.max(1, Math.min(50, (parseInt($('m-guests').value, 10) || 1) + Number(el.dataset.n))); updateHint(); },
    saveBooking,
    calMode: (el) => { st.calMode = el.dataset.mode; st.calDay = ''; $('booking-search').value = ''; renderCalendar(); },
    calDay: (el) => { st.calDay = st.calDay === el.dataset.date ? '' : el.dataset.date; $('cal-date').value = ''; renderCalendar(); },
    venueTab: (el) => setVenueTab(el.dataset.tab),
    blockType: (el) => {
        st.blockType = el.dataset.type;
        document.querySelectorAll('.seg button').forEach(b => b.classList.toggle('on', b === el));
        $('slot-picker').hidden = st.blockType !== 'slots';
    },
    toggleSlot: (el) => { const s = el.dataset.slot; if (st.blockSlots.has(s)) st.blockSlots.delete(s); else st.blockSlots.add(s); renderSlotGrid(); },
    saveBlock,
    saveLast,
    unblock: (el) => unblock(el.dataset.date, el.dataset.type),
    pickFile: (el) => $(el.dataset.target).click(),
    addGalleryUrl: () => addUrl('gallery-url', st.gallery),
    addMenuUrl: () => addUrl('menu-url', st.menuImages),
    removePhoto: (el) => { (el.dataset.list === 'gallery' ? st.gallery : st.menuImages).splice(Number(el.dataset.index), 1); renderPhotos(); },
    saveProfile,
    waitBook: (el) => waitBook(el.dataset.id),
    waitMessage: (el) => waitMessage(el.dataset.id),
    waitRemove: (el) => waitRemove(el.dataset.id),
});

$('login-view').addEventListener('submit', login);
$('booking-search').addEventListener('input', renderCalendar);
$('cal-date').addEventListener('change', () => { st.calDay = $('cal-date').value; renderCalendar(); });
$('block-date').addEventListener('change', () => { st.blockSlots.clear(); renderSlotGrid(); });
$('gallery-file').addEventListener('change', (e) => uploadTo('gallery', e.target, 'gallery-btn', 800, 0.8, 1, st.gallery));
$('menu-file').addEventListener('change', (e) => uploadTo('menu', e.target, 'menu-btn', 1200, 0.85, null, st.menuImages));
$('m-now').addEventListener('change', seatNowChanged);
$('m-date').addEventListener('change', () => { if (!editing) fillTimes(); updateHint(); });
['m-time', 'm-guests', 'm-duration'].forEach(id => $(id).addEventListener('change', updateHint));
['screen', 'table'].forEach(k => {
    $(`set-${k}`).checked = setting(k);
    $(`set-${k}`).addEventListener('change', (e) => { saveSetting(k, e.target.checked); keepScreenOn(); });
});
setInterval(() => { tick(); remind(); showSoundOff(); keepScreenOn(); }, 10000);
setInterval(() => { if (!$('dashboard-view').hidden) { renderAll(); showPaused(); } }, 60000);
