// Tawelty admin page (admin.html).
// Views: Overview, Venues (list + editor), Requests, Reports, Settings.
import { app, db, firebaseConfig, ADMIN_EMAIL, initializeApp } from './fb-app.js';
import { getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged, createUserWithEmailAndPassword } from './fb-auth.js';
import {
    collection, addDoc, doc, setDoc, getDocs, getDoc, deleteDoc, updateDoc, query, where, deleteField, writeBatch, serverTimestamp
} from './fb-firestore.js';
import { getStorage, ref, uploadBytes, getDownloadURL } from './fb-storage.js';
import { esc, bgUrl, PLACEHOLDER_IMG, digitsOnly, formatDate, formatTime12, bindActions, $ } from './utils.js';
import { damascusDateStr, addDays } from './time.js';
import { venueSettings, nightOf, currentNight } from './booking-core.js';
import { syncBookings, clearOrphanSlots } from './sync.js';
import { openGrowth } from './admin-stats.js';
import { mountShareLinks } from './share-links.js';

const auth = getAuth(app);
const storage = getStorage(app);

const st = {
    venues: [],          // [{ id, ...data }]
    editing: null,       // venue id, 'new', or null
    original: null,      // the venue as it was opened
    live: true,          // the Live / Hidden switch
    dirty: false,
    request: null,       // the Join us request a new venue comes from
    reportRows: [],
    heroFile: null,
};

// ── SMALL HELPERS ──
let toastTimer;
function notify(text) {
    $('toast').textContent = text;
    $('toast').classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.remove('on'), 5000);
}
const failed = (e) => { console.error(e); notify('Something went wrong: ' + (e.message || e)); };
const val = (id) => $(id).value.trim();
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
async function busy(btnId, label, work) {
    const btn = $(btnId), before = btn.textContent;
    btn.disabled = true;
    btn.textContent = label;
    try { return await work(); } finally { btn.disabled = false; btn.textContent = before; }
}
function badge(view, n) { const el = $(`dot-${view}`); el.hidden = !n; el.textContent = n; }

// ── SIGN IN ──
function login(e) {
    e.preventDefault();
    $('login-error').hidden = true;
    $('login-btn').textContent = 'Signing in…';
    signInWithEmailAndPassword(auth, val('email'), $('password').value).catch((err) =>
        showLogin(['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found', 'auth/invalid-email'].includes(err.code) ? 'Wrong email or password.' : err.message));
}
function showLogin(msg = '') {
    $('login-section').hidden = false;
    $('dashboard-section').hidden = true;
    $('login-btn').textContent = 'Sign in';
    if (msg) { $('login-error').textContent = msg; $('login-error').hidden = false; }
}
const logout = () => { if (leaveEditor()) signOut(auth).then(() => window.location.reload()); };

// admin.html and this file must come from the same upload. Right after an upload the
// browser can still hold the old page for a few minutes: fetch the new one, once.
// Change both numbers together (here and data-version in admin.html).
const VERSION = '8.3.1';
async function pageIsCurrent() {
    if (document.documentElement.dataset.version === VERSION) return true;
    let tried = true;
    try { tried = sessionStorage.getItem('admin_refreshed') === VERSION; sessionStorage.setItem('admin_refreshed', VERSION); } catch { /* storage blocked: don't loop */ }
    if (!tried) {
        try { await fetch(location.pathname, { cache: 'reload' }); } catch { /* offline */ }
        location.reload();
        return false;
    }
    setTimeout(() => notify('This page is from an older version. Check that the new admin.html was uploaded, then refresh.'), 1500);
    return true;
}

onAuthStateChanged(auth, async (user) => {
    if (!(await pageIsCurrent())) return;
    if (!user) return showLogin();
    if (user.email !== ADMIN_EMAIL) { await signOut(auth); return showLogin('This page is for the Tawelty admin only.'); }
    $('login-section').hidden = true;
    $('dashboard-section').hidden = false;
    $('who').textContent = user.email;
    try { await loadVenues(); } catch (e) { failed(e); }
    setView('overview');
    loadRequests();
});

// ── VIEWS ──
function setView(view) {
    if (view !== 'venues' && !leaveEditor()) return;
    ['overview', 'venues', 'requests', 'reports', 'growth', 'settings'].forEach(v => { $(`view-${v}`).hidden = v !== view; });
    document.querySelectorAll('.nav-tab').forEach(b => {
        b.classList.toggle('active', b.dataset.nav === view);
        if (b.dataset.nav === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    window.scrollTo(0, 0);
    if (view === 'overview') loadOverview();
    if (view === 'venues') renderVenues();
    if (view === 'requests') loadRequests();
    if (view === 'reports') openReports();
    if (view === 'growth') {
        openGrowth();
        mountShareLinks($('growth-share'), { venues: st.venues.filter(v => v.venueType !== 'fanzone'), notify });
    }
    if (view === 'settings') loadHero();
}

// ── OVERVIEW ──
// A booking at 1 AM counts for the night before, by that venue's hours.
const hoursFor = (name) => venueSettings(st.venues.find(v => v.name === name) || {});
const nightDate = (b) => (b.date && b.time ? nightOf(b.date, b.time, hoursFor(b.restaurant)).date : b.date || '');

async function loadOverview() {
    const today = damascusDateStr();
    try {
        const read = async (f, v) => (await getDocs(query(collection(db, 'reservations'), where(f, '==', v)))).docs.map(d => d.data()).filter(b => !b.archived);
        const [last, day, next, pending] = await Promise.all([read('date', addDays(today, -1)), read('date', today), read('date', addDays(today, 1)), read('status', 'Pending')]);
        // "Today" is each venue's own night, which can run past midnight.
        const on = [...last, ...day, ...next].filter(b => b.status !== 'Declined' && nightDate(b) === currentNight(hoursFor(b.restaurant)).date);
        const waiting = pending.filter(b => b.date >= today);
        const guests = on.filter(b => b.status !== 'No-Show').reduce((n, b) => n + (parseInt(b.persons, 10) || 0), 0);
        const shown = st.venues.filter(v => v.venueType !== 'fanzone');   // old fan zones aren't on the site
        const live = shown.filter(v => v.isOpen !== false).length;
        $('ov-kpis').innerHTML = [
            [on.length, 'Bookings today', plural(guests, 'guest')],
            [waiting.length, 'Waiting for an answer', 'today and later'],
            [live, 'Venues live', plural(shown.length - live, 'hidden', 'hidden')],
        ].map(([n, l, sub]) => `<div class="kpi"><b>${n}</b>${l}<span>${sub}</span></div>`).join('');

        const by = (list) => { const m = new Map(); list.forEach(b => m.set(b.restaurant, [...(m.get(b.restaurant) || []), b])); return [...m].sort((a, b) => b[1].length - a[1].length); };
        const age = (b) => { const ms = b.createdAt?.toMillis?.(); if (!ms) return ''; const m = Math.max(0, Math.round((Date.now() - ms) / 60000)); return m < 60 ? `${m} min` : m < 2880 ? plural(Math.round(m / 60), 'hour') : plural(Math.round(m / 1440), 'day'); };
        $('ov-waiting').innerHTML = by(waiting).map(([name, list]) => {
            const v = st.venues.find(x => x.name === name);
            const oldest = [...list].sort((a, b) => (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0))[0];
            const phone = v && digitsOnly(v.phone);
            return `<div class="row"><div><b>${esc(name)}</b><span>${plural(list.length, 'request')}${age(oldest) ? `, oldest ${age(oldest)} ago` : ''}</span></div>${phone ? `<a class="btn btn-quiet" href="tel:${phone.startsWith('0') ? '' : '+'}${phone}">Call</a>` : ''}</div>`;
        }).join('') || '<p class="none">Every request has been answered.</p>';
        $('ov-today').innerHTML = by(on).map(([name, list]) => `<div class="row"><div><b>${esc(name)}</b></div><span>${plural(list.length, 'booking')}, ${plural(list.reduce((n, b) => n + (parseInt(b.persons, 10) || 0), 0), 'guest')}</span></div>`).join('')
            || '<p class="none">No bookings today yet.</p>';
    } catch (e) { failed(e); }
}

// ── VENUES ──
async function loadVenues() {
    const snap = await getDocs(collection(db, 'restaurants'));
    st.venues = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}
function renderVenues() {
    const q = val('v-search').toLowerCase();
    const list = st.venues.filter(v => !q || [v.name, v.nameAr, v.location, v.city].some(x => String(x || '').toLowerCase().includes(q)));
    $('v-items').innerHTML = list.map(v => `<button type="button" class="v-item ${st.editing === v.id ? 'on' : ''}" data-action="editVenue" data-id="${esc(v.id)}">
        <div><b>${esc(v.name)}</b><span>${esc([v.location, v.city && v.city !== 'Damascus' ? v.city : ''].filter(Boolean).join(', '))}</span></div>
        <em class="${v.isOpen === false || v.venueType === 'fanzone' ? 'off' : ''}">${v.venueType === 'fanzone' ? 'Old fan zone, not shown' : v.isOpen === false ? 'Hidden' : 'Live'}</em></button>`).join('')
        || `<p class="none">${st.venues.length ? 'No venue matches.' : 'No venues yet.'}</p>`;
}

// Asks before throwing away typing. Returns true when it's fine to go on.
function leaveEditor() {
    if (st.dirty && !confirm('You have changes that aren’t saved. Leave without saving?')) return false;
    st.dirty = false;
    return true;
}
function closeEditor() {
    if (!leaveEditor()) return;
    st.editing = null;
    st.request = null;
    $('ed-box').hidden = true;
    $('ed-empty').hidden = false;
    $('venues').classList.remove('editing');
    renderVenues();
}

const HOURS = [];
for (let h = 0; h <= 24; h += 0.5) HOURS.push(h);
const hourText = (h) => (h === 24 ? '12:00 AM (midnight)' : h === 12 ? '12:00 PM (noon)' : formatTime12(h));
function fillHours() {
    const opts = (list) => list.map(h => `<option value="${h}">${hourText(h)}</option>`).join('');
    $('res-open').innerHTML = opts(HOURS.filter(h => h < 24));
    fillClosing(24, 0);
}
// Closing times run from half an hour after opening to 24 hours later, so 2 AM is
// "26". The last booking is counted back from closing.
function fillClosing(close = Number($('res-close').value), before = Number($('res-last-before').value)) {
    const open = Number($('res-open').value);
    let html = '';
    for (let h = open + 0.5; h <= open + 24; h += 0.5) html += `<option value="${h}">${h === open + 24 ? 'Open 24 hours' : h > 24 ? `${formatTime12(h)} (after midnight)` : hourText(h)}</option>`;
    $('res-close').innerHTML = html;
    while (close <= open) close += 24;
    while (close > open + 24) close -= 24;
    $('res-close').value = String(close);
    const choices = [...new Set([0, 0.5, 1, 1.5, 2, 2.5, 3, 4, before])].filter(h => h < close - open).sort((a, b) => a - b);
    $('res-last-before').innerHTML = choices.map(h => `<option value="${h}">${h === 0 ? 'At closing time' : h === 0.5 ? 'Half an hour before' : h === 1 ? '1 hour before' : `${h} hours before`}</option>`).join('');
    $('res-last-before').value = String(choices.includes(before) ? before : 0);
    hoursNote();
}
function hoursNote() {
    const close = Number($('res-close').value), before = Number($('res-last-before').value);
    $('hours-note').textContent = `Guests can book from ${formatTime12(Number($('res-open').value))} to ${formatTime12(close - before)}${close - before >= 24 ? ' (after midnight)' : ''}.`;
}

const TEXT_FIELDS = {
    'res-name': 'name', 'res-name-ar': 'nameAr', 'res-location': 'location', 'res-location-ar': 'locationAr', 'res-cuisine-ar': 'cuisineAr',
    'res-image': 'image', 'res-price': 'price', 'res-description': 'description', 'res-description-ar': 'descriptionAr', 'res-menu-pdf': 'menuPdfUrl',
    'res-phone': 'phone', 'res-map': 'mapUrl', 'res-btn-text': 'btnText', 'res-btn-text-ar': 'btnTextAr',
};

function fillEditor(v, id) {
    st.editing = id;
    st.original = v;
    st.live = v.isOpen !== false;
    Object.entries(TEXT_FIELDS).forEach(([el, key]) => { $(el).value = v[key] ?? ''; });
    // An old fan zone's category isn't a cuisine.
    $('res-cuisine').value = v.venueType === 'fanzone' ? '' : v.cuisine || '';
    $('res-city').value = v.city || 'Damascus';
    if (!v.price) $('res-price').value = '$$';
    const s = venueSettings(v);
    $('res-open').value = String(s.open);
    fillClosing(s.close, s.lastBefore);
    $('res-capacity').value = v.capacity ?? '';
    $('res-tables').value = v.tables ?? '';
    $('res-online-tables').value = v.onlineTables ?? '';
    $('res-duration').value = v.duration ?? 3;
    $('res-max-party').value = v.maxParty ?? '';
    $('res-vip').value = v.vipThreshold ?? 3;
    $('mgr-username').value = '';
    $('mgr-pass').value = '';
    const isNew = id === 'new';
    $('ed-title').textContent = isNew ? 'New venue' : v.name;
    $('btn-save').textContent = isNew ? 'Create venue' : 'Save changes';
    $('ed-links').hidden = $('delete-wrap').hidden = $('accounts-wrap').hidden = $('btn-add-login').hidden = isNew;
    $('new-login-hint').hidden = !isNew;
    if (!isNew) {
        mountShareLinks($('venue-share'), { venue: { id, name: v.name }, notify });
        loadLogins();
    }
    const r = st.request;
    $('ed-req').hidden = !(isNew && r);
    if (r) $('ed-req').textContent = `From a Join us request by ${r.ownerName}${r.phone ? `, +${r.phone}` : ''}. Add the hours, tables and a staff login, then create the venue.`;
    document.querySelectorAll('#ed-tabs .chip').forEach(c => c.classList.remove('miss'));
    document.querySelectorAll('#ed-box .bad').forEach(x => x.classList.remove('bad'));
    showLive();
    showCover();
    setTab('basics');
    $('ed-empty').hidden = true;
    $('ed-box').hidden = false;
    $('venues').classList.add('editing');
    st.dirty = false;
    renderVenues();
    window.scrollTo(0, 0);
}

async function editVenue(id) {
    if (!leaveEditor()) return;
    try {
        const snap = await getDoc(doc(db, 'restaurants', id));
        if (!snap.exists()) { notify('That venue no longer exists.'); await loadVenues(); return renderVenues(); }
        st.request = null;
        fillEditor(snap.data(), id);
    } catch (e) { failed(e); }
}
function newVenue(prefill = {}, request = null) {
    if (!leaveEditor()) return;
    st.request = request;
    fillEditor({ openTime: 12, closeTime: 24, ...prefill }, 'new');
    if (request) st.dirty = true;
}

function setTab(tab) {
    document.querySelectorAll('#ed-tabs .chip').forEach(c => c.classList.toggle('active', c.dataset.tab === tab));
    ['basics', 'hours', 'photos', 'contact', 'logins'].forEach(k => { $(`ed-${k}`).hidden = k !== tab; });
    // On a phone the tabs scroll sideways: keep the open one in view.
    const bar = $('ed-tabs'), chip = bar.querySelector('.active');
    bar.scrollLeft += chip.getBoundingClientRect().left + chip.offsetWidth / 2 - bar.getBoundingClientRect().left - bar.clientWidth / 2;
}
function showCover() { $('cover').style.backgroundImage = bgUrl(val('res-image'), PLACEHOLDER_IMG); }
function showLive() {
    $('ed-live').textContent = st.live ? 'Live on the site' : 'Hidden';
    $('ed-live').classList.toggle('on', st.live);
    $('ed-live').setAttribute('aria-pressed', String(st.live));
}

// For a saved venue the switch works at once. A new venue keeps the choice until it's created.
async function toggleLive() {
    const next = !st.live;
    if (st.editing === 'new') { st.live = next; return showLive(); }
    if (!next && !confirm('Hide this venue? Guests won’t see it or book it until you make it live again.')) return;
    try {
        await updateDoc(doc(db, 'restaurants', st.editing), { isOpen: next });
        st.live = next;
        const v = st.venues.find(x => x.id === st.editing);
        if (v) v.isOpen = next;
        showLive();
        renderVenues();
        notify(next ? 'The venue is live on the site.' : 'The venue is hidden from guests.');
    } catch (e) { failed(e); }
}

// Points at the first problem and opens its tab.
function complain(id, text) {
    const pane = $(id).closest('#ed-basics, #ed-hours, #ed-photos, #ed-contact, #ed-logins');
    const tab = pane.id.slice(3);
    setTab(tab);
    document.querySelector(`#ed-tabs .chip[data-tab="${tab}"]`).classList.add('miss');
    $(id).classList.add('bad');
    $(id).focus();
    notify(text);
    return null;
}

function readForm() {
    document.querySelectorAll('#ed-tabs .chip').forEach(c => c.classList.remove('miss'));
    const isNew = st.editing === 'new';
    const d = {};
    Object.entries(TEXT_FIELDS).forEach(([el, key]) => { d[key] = val(el); });
    const same = (v) => String(v.name || '').trim().toLowerCase() === d.name.toLowerCase();
    if (!d.name) return complain('res-name', 'Please add the name in English.');
    if (st.venues.some(v => v.id !== st.editing && same(v))) return complain('res-name', 'Another venue already has this name. Bookings are linked by name, so each needs its own.');
    if (!d.location) return complain('res-location', 'Please add the area.');
    const number = (id) => { const n = parseFloat($(id).value); return isNaN(n) ? null : n; };
    const capacity = number('res-capacity'), tables = number('res-tables');
    if (!(capacity >= 1)) return complain('res-capacity', 'Please add the number of seats.');
    if (!(tables >= 1)) return complain('res-tables', 'Please add the number of tables.');
    const openTime = Number($('res-open').value), closeTime = Number($('res-close').value);
    const duration = number('res-duration') ?? 3;
    if (duration < 0.5 || duration > 8) return complain('res-duration', 'Hours per visit must be between 0.5 and 8.');
    const online = number('res-online-tables');
    if (online !== null && online > tables) return complain('res-online-tables', 'This can’t be more than the number of tables.');
    for (const [id, u] of [['res-image', d.image], ['res-menu-pdf', d.menuPdfUrl], ['res-map', d.mapUrl]]) {
        if (u && !/^(https?:\/\/|data:image\/)/i.test(u)) return complain(id, 'Links must start with https://');
    }
    const maxParty = number('res-max-party');
    // venueType is no longer written: fan zones are gone, and an old fan-zone
    // listing keeps its type (and so stays off the site) when it is edited.
    return Object.assign(d, {
        city: $('res-city').value,
        cuisine: val('res-cuisine') || 'General',
        price: d.price || '$$', isOpen: st.live,
        capacity, tables, onlineTables: online ?? tables, duration, openTime, closeTime,
        vipThreshold: number('res-vip') || 3,
        // An emptied optional field is removed from a saved venue, and left out of a new one.
        lastBefore: Number($('res-last-before').value),
        ...(isNew ? {} : { lastSeating: deleteField() }),   // the older way of saving it
        ...(maxParty ? { maxParty } : isNew ? {} : { maxParty: deleteField() }),
    });
}

function readLogin() {
    const username = val('mgr-username').toLowerCase().replace(/\s+/g, '_');
    const pass = $('mgr-pass').value;
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(username)) return complain('mgr-username', 'Please add a username using English letters, numbers, dots or underscores.');
    if (pass.length < 6) return complain('mgr-pass', 'The password needs at least 6 characters.');
    return { username, pass, email: `${username}@tawelty.com` };
}

async function saveVenue() {
    const data = readForm();
    if (!data) return;
    const isNew = st.editing === 'new';
    const loginData = isNew ? readLogin() : null;
    if (isNew && !loginData) return;
    try {
        await busy('btn-save', isNew ? 'Creating…' : 'Saving…', async () => {
            if (isNew) {
                // The login comes first: if the username is taken, nothing else has been created.
                // If the venue then fails to save, trying again doesn't create the login twice.
                const key = `${loginData.email}|${data.name}`;
                if (st.loginMade !== key) { await createLogin(loginData, data.name); st.loginMade = key; }
                const made = await addDoc(collection(db, 'restaurants'), { ...data, gallery: [], menuImages: [] });
                if (st.request) await updateDoc(doc(db, 'signup_requests', st.request.id), { status: 'accepted', acceptedAt: serverTimestamp() });
                st.editing = made.id;
            } else {
                await updateDoc(doc(db, 'restaurants', st.editing), data);
                const old = st.original.name;
                if (data.name !== old) {
                    // Staff logins are linked by name, so move them to the new name.
                    const snap = await getDocs(query(collection(db, 'managers'), where('restaurant', '==', old)));
                    await Promise.all(snap.docs.map(d => updateDoc(doc(db, 'managers', d.id), { restaurant: data.name })));
                }
            }
        });
        const renamed = !isNew && data.name !== st.original.name;
        st.dirty = false;
        st.request = null;
        await loadVenues();
        const fresh = st.venues.find(v => v.id === st.editing);
        const { id, ...rest } = fresh;
        fillEditor(rest, id);
        if (isNew) { setTab('logins'); loadRequests(); }
        notify(isNew ? `${data.name} is ready. Staff sign in as ${loginData.username}.` : renamed ? 'Saved. Bookings made under the old name keep the old name.' : 'Saved.');
    } catch (e) {
        if (e.code === 'auth/email-already-in-use') complain('mgr-username', 'That username is taken. Please choose another.');
        else failed(e);
    }
}

async function deleteVenue() {
    const v = st.venues.find(x => x.id === st.editing);
    if (!v || prompt(`This removes ${v.name} from Tawelty and can’t be undone.\n\nType the venue’s name to confirm:`) !== v.name) return;
    try {
        await deleteDoc(doc(db, 'restaurants', v.id));
        st.dirty = false;
        await loadVenues();
        closeEditor();
        notify(`${v.name} was deleted.`);
    } catch (e) { failed(e); }
}

// ── STAFF LOGINS ──
// Creates the sign-in account on a second Firebase app, so the admin stays signed in.
async function createLogin({ email, pass, username }, restaurant) {
    const second = getAuth(initializeApp(firebaseConfig, 'Secondary-' + Date.now()));
    await createUserWithEmailAndPassword(second, email, pass);
    await signOut(second);
    await setDoc(doc(db, 'managers', email), { restaurant, username, createdAt: serverTimestamp() });
}
async function loadLogins() {
    const box = $('accounts-list'), forId = st.editing;
    box.innerHTML = '<p class="none">Loading…</p>';
    try {
        const snap = await getDocs(query(collection(db, 'managers'), where('restaurant', '==', st.original.name)));
        if (st.editing !== forId) return;
        box.innerHTML = snap.docs.map(d => {
            const username = d.data().username || d.id.replace('@tawelty.com', '');
            const data = `data-email="${esc(d.id)}" data-username="${esc(username)}"`;
            return `<div class="row"><div><b dir="ltr">${esc(username)}</b></div><div class="acts"><button type="button" class="btn btn-quiet" data-action="resetPassword" ${data}>New password</button><button type="button" class="btn danger" data-action="deleteLogin" ${data}>Remove</button></div></div>`;
        }).join('') || '<p class="none">No logins yet. Nobody can answer bookings for this venue.</p>';
    } catch (e) { box.innerHTML = '<p class="none">Couldn’t load the logins.</p>'; console.error(e); }
}
async function addLogin() {
    const data = readLogin();
    if (!data) return;
    try {
        await busy('btn-add-login', 'Adding…', () => createLogin(data, st.original.name));
        $('mgr-username').value = '';
        $('mgr-pass').value = '';
        notify(`Login added: ${data.username}`);
        loadLogins();
    } catch (e) {
        if (e.code === 'auth/email-already-in-use') complain('mgr-username', 'That username is taken. Please choose another.');
        else failed(e);
    }
}
async function deleteLogin(el) {
    if (!confirm(`Remove ${el.dataset.username}? They lose access to the staff portal straight away.`)) return;
    try { await deleteDoc(doc(db, 'managers', el.dataset.email)); loadLogins(); } catch (e) { failed(e); }
}
// A browser can't change another person's password. If the sign-in account still
// exists, it has to be deleted in the Firebase console first; the staff access
// record is only replaced once the new password works.
async function resetPassword(el) {
    const { email, username } = el.dataset;
    const pass = prompt(`New password for ${username} (at least 6 characters):`);
    if (pass === null) return;
    if (pass.trim().length < 6) return notify('The password needs at least 6 characters.');
    try {
        await createLogin({ email, pass, username }, st.original.name);
        notify(`New password set for ${username}.`);
        loadLogins();
    } catch (e) {
        if (e.code === 'auth/email-already-in-use') alert(`Firebase only lets you change this password in two steps:\n\n1. In the Firebase console, open Authentication → Users and delete ${email}.\n2. Come back here and press New password again.\n\nTheir staff access stays in place meanwhile.`);
        else failed(e);
    }
}

// ── PHOTOS ──
// Shrinks and centre-crops a photo before upload (16/10 cards, 2/1 home photo).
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

const cleanName = (name) => name.replace(/[^\w.\-]+/g, '_').slice(-60);

async function uploadPhoto(path, file, width, quality, ratio) {
    const blob = await compressImage(file, width, quality, ratio);
    const storageRef = ref(storage, path);
    await uploadBytes(storageRef, blob, { contentType: 'image/jpeg' });
    return getDownloadURL(storageRef);
}
async function uploadCard(input) {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    try {
        $('res-image').value = await busy('image-btn', 'Uploading…', () => uploadPhoto(`restaurants/card_${Date.now()}_${cleanName(file.name)}`, file, 800, 0.8, 16 / 10));
        st.dirty = true;
        showCover();
        notify('Photo uploaded. Save to publish it.');
    } catch (e) { failed(e); }
}
async function loadHero() {
    if (st.heroFile) return;
    try {
        const snap = await getDoc(doc(db, 'app_settings', 'homepage'));
        $('hero-cover').style.backgroundImage = bgUrl(snap.exists() ? snap.data().backgroundImage : '', 'img/hero-damascus.webp');
    } catch (e) { console.error(e); }
}
function chooseHero(input) {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    st.heroFile = file;
    $('hero-cover').style.backgroundImage = `url('${URL.createObjectURL(file)}')`;
    $('btn-hero').hidden = false;
}
async function saveHero() {
    if (!st.heroFile) return;
    try {
        const url = await busy('btn-hero', 'Uploading…', () => uploadPhoto(`homepage/background_${Date.now()}.jpg`, st.heroFile, 1920, 0.85, 2));
        await setDoc(doc(db, 'app_settings', 'homepage'), { backgroundImage: url, updatedAt: serverTimestamp() });
        st.heroFile = null;
        $('btn-hero').hidden = true;
        notify('The home page photo is updated.');
    } catch (e) { failed(e); }
}

// ── JOIN US REQUESTS ──
let requests = [];
async function loadRequests() {
    try {
        const snap = await getDocs(collection(db, 'signup_requests'));
        requests = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
        const isPending = (r) => (r.status || 'pending') === 'pending';
        badge('requests', requests.filter(isPending).length);
        $('requests-list').innerHTML = [...requests.filter(isPending), ...requests.filter(r => !isPending(r))].map(r => {
            const phone = digitsOnly(r.phone), pending = isPending(r), id = esc(r.id);
            const when = r.createdAt?.toDate ? formatDate(r.createdAt.toDate().toISOString(), 'en', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
            return `<article class="box">
                <div class="ed-head"><h2>${esc(r.name || r.nameAr || 'No name')}${r.nameAr && r.nameAr !== r.name ? ` <span dir="rtl">${esc(r.nameAr)}</span>` : ''}</h2>${pending ? '<span class="tag gold">New</span>' : `<span class="tag ${r.status === 'accepted' ? 'ok' : ''}">${r.status === 'accepted' ? 'Accepted' : 'Rejected'}</span>`}</div>
                <p>${esc([r.type || 'Restaurant', r.cuisine, r.location, r.city].filter(Boolean).join(', '))}<br>${esc([r.ownerName, phone ? '+' + phone : '', r.email, when].filter(Boolean).join(', '))}${r.message ? `<br>“${esc(r.message)}”` : ''}</p>
                <div class="acts"><button type="button" class="btn ${pending ? 'btn-gold' : 'btn-quiet'}" data-action="acceptRequest" data-id="${id}">${pending ? 'Accept and set up' : 'Set up again'}</button>
                ${phone ? `<a class="btn btn-quiet" href="https://wa.me/${phone}" target="_blank" rel="noopener">WhatsApp</a>` : ''}
                ${pending ? `<button type="button" class="btn btn-quiet" data-action="rejectRequest" data-id="${id}">Reject</button>` : ''}</div></article>`;
        }).join('') || '<div class="box"><p class="none">No requests yet.</p></div>';
    } catch (e) { failed(e); }
}
function acceptRequest(id) {
    const r = requests.find(x => x.id === id);
    if (!r) return;
    setView('venues');
    newVenue({ name: r.name || '', nameAr: r.nameAr || '', city: r.city, location: r.location || '', cuisine: r.cuisine || r.type || '' }, r);
}
async function rejectRequest(id) {
    if (!confirm('Reject this request?')) return;
    try { await updateDoc(doc(db, 'signup_requests', id), { status: 'rejected', rejectedAt: serverTimestamp() }); loadRequests(); } catch (e) { failed(e); }
}

// ── REPORTS ──
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function openReports() {
    const keepV = $('rep-venue').value || 'ALL', keepM = $('rep-month').options.length ? $('rep-month').value : null;
    $('rep-venue').innerHTML = '<option value="ALL">All venues</option>' + st.venues.map(v => `<option value="${esc(v.name)}">${esc(v.name)}</option>`).join('');
    $('rep-venue').value = keepV;
    if (!$('rep-venue').value) $('rep-venue').value = 'ALL';
    const [y, m] = damascusDateStr().split('-').map(Number);
    let html = '<option value="">All time</option>';
    for (let i = 2; i >= -36; i--) {
        const d = new Date(Date.UTC(y, m - 1 + i, 1)).toISOString().slice(0, 7);
        html += `<option value="${d}">${formatDate(d + '-01', 'en', { month: 'long', year: 'numeric' })}</option>`;
    }
    $('rep-month').innerHTML = html;
    $('rep-month').value = keepM ?? damascusDateStr().slice(0, 7);
    generateReport();
}

let reportRun = 0;
async function generateReport() {
    const name = $('rep-venue').value, month = $('rep-month').value, run = ++reportRun;
    try {
        const all = collection(db, 'reservations');
        const snap = await getDocs(name === 'ALL' ? all : query(all, where('restaurant', '==', name)));
        if (run !== reportRun) return;
        const rows = snap.docs.map(d => d.data()).filter(r => !month || String(nightDate(r)).startsWith(month)).sort((a, b) => String(b.date).localeCompare(String(a.date)));
        st.reportRows = rows;
        const n = { seated: 0, guests: 0, accepted: 0, noShow: 0, cancelled: 0, waiting: 0 };
        const byDay = new Array(7).fill(0);
        rows.forEach(r => {
            if (r.archived === true || r.status === 'Declined') { n.cancelled++; return; }
            if (r.status === 'No-Show') { n.noShow++; return; }
            if (r.status === 'Pending') { n.waiting++; return; }
            if (r.status === 'Seated' || r.status === 'Finished') { n.seated++; n.guests += parseInt(r.persons, 10) || 0; } else if (r.status === 'Accepted') n.accepted++; else return;
            if (r.date) byDay[new Date(nightDate(r) + 'T12:00:00Z').getUTCDay()]++;
        });
        $('rep-kpis').innerHTML = [
            [rows.length, 'Bookings', 'all requests'], [n.seated, 'Seated', plural(n.guests, 'guest')], [n.accepted, 'Confirmed', 'not marked as seated'],
            [n.waiting, 'Unanswered', ''], [n.noShow, 'No-shows', ''], [n.cancelled, 'Cancelled', 'or declined'],
        ].map(([v, l, sub]) => `<div class="kpi"><b>${v}</b>${l}${sub ? `<span>${sub}</span>` : ''}</div>`).join('');
        const top = Math.max(1, ...byDay);
        // The week starts on Saturday in Syria.
        $('rep-bars').innerHTML = [6, 0, 1, 2, 3, 4, 5].map(d => `<div class="bar"><div><b>${byDay[d]}</b><i style="height:${Math.round((byDay[d] / top) * 78)}%"></i></div>${DAYS[d]}</div>`).join('');
        $('rep-reviews').innerHTML = rows.filter(r => r.isReviewed).map(r => {
            const stars = Math.max(0, Math.min(5, Number(r.rating) || 0));
            return `<div class="row"><div><b>${esc(r.name)}${name === 'ALL' ? `, ${esc(r.restaurant)}` : ''}</b><span class="stars" role="img" aria-label="${stars} out of 5">${'★'.repeat(stars)}</span>${r.reviewText ? `<br><span>${esc(r.reviewText)}</span>` : ''}</div><span style="white-space:nowrap;">${esc(formatDate(r.date, 'en', { day: 'numeric', month: 'short' }))}</span></div>`;
        }).join('') || '<p class="none">No reviews in this period.</p>';
    } catch (e) { failed(e); }
}

function exportToCSV() {
    if (!st.reportRows.length) return notify('There is nothing to download for this period.');
    // Cells that start with = + - @ would run as formulas in Excel: prefix them.
    const cell = (v) => {
        let s = String(v ?? '');
        if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
        return `"${s.replace(/"/g, '""')}"`;
    };
    const headers = ['Restaurant', 'Customer Name', 'Phone', 'Date', 'Time', 'Guests', 'Status', 'Duration', 'Rating', 'Comment', 'Note'];
    const rows = st.reportRows.map(r => [
        cell(r.restaurant), cell(r.name || 'Walk-in'),
        r.phone && /^\d+$/.test(r.phone) ? `="${r.phone}"` : cell(r.phone || 'N/A'),
        cell(r.date || 'N/A'), cell(r.time || 'N/A'), cell(r.persons || '0'),
        cell(r.archived ? 'Archived/Cancelled' : (r.status || 'Unknown')),
        cell(r.duration || '3'), cell(r.isReviewed ? r.rating : 'N/A'), cell(r.isReviewed ? r.reviewText : 'N/A'), cell(r.note || ''),
    ].join(','));
    const blob = new Blob(['\uFEFF' + [headers.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    const name = $('rep-venue').value;
    const month = $('rep-month').value || 'All_Time';
    link.href = URL.createObjectURL(blob);
    link.download = `Tawelty_${name === 'ALL' ? 'All' : name.replace(/\s+/g, '_')}_${month}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
}

// ── SETTINGS: AVAILABILITY AND REVIEWS (safe to repeat) ──
async function prepareAll() {
    const msg = $('prep-msg');
    msg.textContent = '';
    try {
        await busy('btn-prepare', 'Working…', async () => {
            const read = async () => (await getDocs(collection(db, 'reservations'))).docs.map(d => ({ id: d.id, data: d.data() }));
            let changed = await syncBookings(await read());
            // A second pass publishes reviews for bookings that only just got their code.
            changed += await syncBookings(await read());
            const bookings = await read();
            let removed = 0;
            for (const r of new Set(bookings.map(b => b.data.restaurant).filter(Boolean))) removed += await clearOrphanSlots(r, bookings.filter(b => b.data.restaurant === r), 30);
            msg.textContent = `Done: ${plural(changed, 'update')} written, ${plural(removed, 'empty hold')} removed.`;
        });
    } catch (e) { console.error(e); msg.textContent = 'It didn’t finish: ' + e.message; }
}

async function clearAllData() {
    if (prompt('This permanently deletes ALL bookings, for every venue, with their availability and published reviews.\n\nType RESET to confirm:') !== 'RESET') return;
    try {
        await busy('btn-erase', 'Erasing…', async () => {
            for (const name of ['reservations', 'slots', 'reviewKeys', 'reviews']) {
                const snap = await getDocs(collection(db, name));
                for (let i = 0; i < snap.docs.length; i += 400) {
                    const b = writeBatch(db);
                    snap.docs.slice(i, i + 400).forEach(d => b.delete(d.ref));
                    await b.commit();
                }
            }
        });
        notify('All bookings were erased.');
    } catch (e) { failed(e); }
}

// ── WIRING ──
bindActions({
    logout,
    setView: (el) => setView(el.dataset.view),
    newVenue: () => newVenue(),
    editVenue: (el) => { if (el.dataset.id !== st.editing) editVenue(el.dataset.id); },
    closeEditor, toggleLive, saveVenue, deleteVenue, addLogin,
    edTab: (el) => setTab(el.dataset.tab),
    resetPassword, deleteLogin,
    pickFile: (el) => $(el.dataset.target).click(),
    saveHero, prepareAll, clearAllData, exportToCSV,
    acceptRequest: (el) => acceptRequest(el.dataset.id),
    rejectRequest: (el) => rejectRequest(el.dataset.id),
});

$('login-section').addEventListener('submit', login);
$('v-search').addEventListener('input', renderVenues);
$('ed-box').addEventListener('input', (e) => { if (e.target.closest('#venue-share')) return; e.target.classList.remove('bad'); if (!e.target.closest('#ed-logins')) st.dirty = true; });
$('res-image').addEventListener('change', showCover);
$('res-open').addEventListener('change', () => fillClosing());
$('res-close').addEventListener('change', () => fillClosing());
$('res-last-before').addEventListener('change', hoursNote);
$('image-file').addEventListener('change', (e) => uploadCard(e.target));
$('hero-file').addEventListener('change', (e) => chooseHero(e.target));
$('rep-venue').addEventListener('change', generateReport);
$('rep-month').addEventListener('change', generateReport);
window.addEventListener('beforeunload', (e) => { if (st.dirty) e.preventDefault(); });
fillHours();
