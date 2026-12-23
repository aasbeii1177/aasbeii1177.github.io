// Tawelty public site: finder, restaurant list, restaurant page, booking, My bookings.
// Used by both index.html (English) and index_ar.html (Arabic); the page's
// <html lang> decides which strings from i18n.js are shown.
import { db } from './fb-app.js';
import {
    collection, getDocs, getDoc, doc, query, where, onSnapshot,
    writeBatch, updateDoc, addDoc, serverTimestamp
} from './fb-firestore.js';
import { damascusDateStr, damascusMinutes, damascusHour, addDays } from './time.js';
import {
    esc, safeUrl, bgUrl, PLACEHOLDER_IMG, checkPhone, formatTime12, formatDate,
    bindActions, $, show
} from './utils.js';
import { fillCountrySelects } from './countries.js';
import {
    slotIdFor, slotDataFrom, venueSettings, computeTimeGrid, seatsByMatch, timeToIndex, indexToTime,
    realSlot, nightOf, currentNight, nightNote, holdsForNight
} from './booking-core.js';
import { STRINGS, CITY_AR } from './i18n.js';

const LANG = document.documentElement.lang === 'ar' ? 'ar' : 'en';
const S = STRINGS[LANG];
// t('key', { n: 3 }) → text with {n} filled in
const t = (key, vars = {}) => String(S[key] ?? STRINGS.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');

const BOOKINGS_KEY = 'tawelty_bookings';
const BOOKING_ID_RE = /^[A-Za-z0-9]{20}$/;

const state = {
    restaurants: [],
    shown: null,          // restaurants after search and filters
    want: { date: '', time: '20:00', guests: 2 },   // what the guest is looking for
    holds: null,          // Map restaurant name → bookings on want.date (null = not known)
    // The booking form:
    current: null, settings: null, date: '', guests: 2, time: '', hours: 0, match: null,
    profileId: null,
};

// ── SMALL MESSAGES ──
let toastTimer;
function notify(text) {
    const el = $('toast');
    el.textContent = text;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), 4500);
}

// ── WORDS ──
function guestsText(n) {
    n = Number(n) || 0;
    if (LANG === 'en') return n === 1 ? '1 guest' : `${n} guests`;
    if (n === 1) return 'ضيف واحد';
    if (n === 2) return 'ضيفان';
    return n <= 10 ? `${n} ضيوف` : `${n} ضيفاً`;
}
const isEvening = () => damascusHour() >= 16;
function dayText(date, long = false) {
    const today = damascusDateStr();
    if (date === today) return t(isEvening() ? 'tonight' : 'today');
    if (date === addDays(today, -1) && damascusHour() < 6) return t('tonight');   // last night isn't over yet
    if (date === addDays(today, 1)) return t('tomorrow');
    return formatDate(date, LANG, long ? { weekday: 'long', day: 'numeric', month: 'long' } : { weekday: 'short', day: 'numeric', month: 'short' });
}
const timeText = (time) => formatTime12(time, LANG);
// "Fri 25 Dec, 1:00 AM (early Saturday)"
const whenText = (date, time, long = true) => `${dayText(date, long)}${sep}${timeText(time)}${nightNote(date, time, LANG)}`;

// ── RESTAURANT FIELDS IN THE PAGE'S LANGUAGE ──
const L = {
    name: (r) => (LANG === 'ar' ? r.nameAr || r.name : r.name) || '',
    altName: (r) => (LANG === 'ar' ? r.name : r.nameAr) || '',
    cuisine: (r) => (LANG === 'ar' ? r.cuisineAr || r.cuisine : r.cuisine) || (r.venueType === 'fanzone' ? t('fanZone') : t('general')),
    location: (r) => (LANG === 'ar' ? r.locationAr || r.location : r.location) || '',
    city: (r) => { const c = r.city || 'Damascus'; return LANG === 'ar' ? (CITY_AR[c] || c) : c; },
    description: (r) => (LANG === 'ar' ? r.descriptionAr || r.description : r.description || r.descriptionAr) || '',
    button: (r) => (LANG === 'ar' ? r.btnTextAr || r.btnText : r.btnText) || (r.venueType === 'fanzone' ? t('bookSeat') : t('reserveTable')),
};
const sep = LANG === 'ar' ? '، ' : ', ';
const isFan = (r) => r.venueType === 'fanzone';
const hoursText = (s) => t('openHours', { from: timeText(s.open), to: timeText(s.close) });

// ==========================================
// NAVIGATION
// ==========================================
function setNav(active) {
    document.querySelectorAll('.nav-tab').forEach(el => {
        const on = el.dataset.nav === active;
        el.classList.toggle('active', on);
        if (on) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
    });
}

function showSection(id) {
    ['home-page', 'booking-page', 'manage-page'].forEach(s => $(s).classList.toggle('active-section', s === id));
    document.body.classList.toggle('form-view', id !== 'home-page');
    document.body.classList.toggle('booking-view', id === 'booking-page');
    window.scrollTo(0, 0);
}

function showHome() { showSection('home-page'); setNav('home'); }

function goHome() {
    // The booking form has its own step in the browser history, so the phone's
    // Back button returns to the list instead of leaving the site.
    if (history.state && history.state.book) { history.back(); return; }
    showHome();
}

function openManage() {
    if (history.state && history.state.book) history.replaceState(null, '', location.pathname);
    showSection('manage-page');
    setNav('manage');
    renderMyBookings();
}

let lastFocus = null;
function openModal(id) {
    lastFocus = document.activeElement;
    $(id).style.display = 'block';
    $(id).scrollTop = 0;
    document.body.classList.add('modal-open');
    $(id).querySelector('.close').focus({ preventScroll: true });
}
function closeModal(id) {
    $(id).style.display = 'none';
    document.body.classList.remove('modal-open');
    if (lastFocus && lastFocus.isConnected) lastFocus.focus({ preventScroll: true });
}

// ==========================================
// HOME: FINDER AND LIST
// ==========================================
async function loadHome() {
    if (history.state) history.replaceState(null, '', location.href);
    setupFinder();
    watchHeroImage();
    try {
        const [snap] = await Promise.all([getDocs(collection(db, 'restaurants')), loadHolds()]);
        state.restaurants = [];
        snap.forEach(d => {
            const r = d.data();
            if (r.isOpen === false) return;
            r.id = d.id;
            if (!r.price) r.price = '$$';
            if (!r.city) r.city = 'Damascus';
            state.restaurants.push(r);
        });
        state.restaurants.sort((a, b) => L.name(a).localeCompare(L.name(b), LANG));
        state.shown = state.restaurants;
        if (!state.touched && setupFinder()) { state.holds = undefined; loadHolds().then(renderList); }
        renderCuisineChips();
        fillFilterSelects();
        renderList();
        openFromAddress();
    } catch (e) {
        console.error(e);
        $('restaurant-list-container').innerHTML = `<p class="list-empty">${esc(t('loadError'))}</p>`;
    }
}

// Runs once at the start, and again when the restaurants (and so the latest closing
// time) are known. Returns true when the chosen day changed.
function setupFinder() {
    // The place open latest decides how late the list goes, and whether last night is still on.
    const places = state.restaurants.filter(r => !isFan(r)).map(venueSettings);
    const latest = places.reduce((a, s) => (s.close > a.close ? s : a), { open: 12, close: 23.5, lastBefore: 0 });
    const lastIdx = Math.min(Math.max(47, Math.round((latest.close - latest.lastBefore) * 2)), 60);
    const night = currentNight(latest);
    const today = night.date, now = night.minutes;
    const before = state.want && state.want.date;
    // Start with a sensible time: 8 PM, or about an hour from now in the evening.
    let first = today, idx = 40;
    if (now >= 19 * 60) idx = Math.ceil((now + 45) / 30);
    if (now > 22 * 60 && idx > lastIdx - 1) { first = addDays(today, 1); idx = 40; }
    state.want = { date: first, time: indexToTime(idx), guests: (state.want && state.want.guests) || 2 };

    let days = '';
    for (let i = 0; i < 30; i++) { const d = addDays(today, i); days += `<option value="${d}">${esc(dayText(d))}</option>`; }
    $('f-day').innerHTML = days;
    let times = '';
    for (let i = 16; i <= lastIdx; i++) times += `<option value="${indexToTime(i)}">${esc(timeText(indexToTime(i)))}</option>`;
    $('f-time').innerHTML = times;
    let sizes = '';
    for (let n = 1; n <= 20; n++) sizes += `<option value="${n}">${n}</option>`;
    $('f-guests').innerHTML = sizes;
    $('f-day').value = state.want.date;
    $('f-time').value = state.want.time;
    $('f-guests').value = String(state.want.guests);
    return before !== state.want.date;
}

async function finderChanged() {
    state.touched = true;
    const dayChanged = state.want.date !== $('f-day').value;
    state.want = { date: $('f-day').value, time: $('f-time').value, guests: Number($('f-guests').value) };
    if (dayChanged) { state.holds = undefined; renderList(); await loadHolds(); }
    renderList();
}

// Every booking hold for the chosen day (no names or numbers), grouped by restaurant.
async function loadHolds() {
    const date = state.want.date;
    let map = null;
    try {
        map = new Map();
        (await readNight([], date)).forEach(s => {
            if (!map.has(s.restaurant)) map.set(s.restaurant, []);
            map.get(s.restaurant).push(s);
        });
    } catch (e) { console.warn('Times unavailable', e); map = null; }
    if (state.want.date === date) state.holds = map;
}

function gridFor(r, date, guests, holds) {
    return computeTimeGrid({
        settings: venueSettings(r), groupSize: guests, holds,
        blocked: (r.blockedSlots && r.blockedSlots[date]) || [],
        date,
    });
}

// The three free times closest to the one the guest wants.
function nearestTimes(r) {
    const { date, time, guests } = state.want;
    if (guests > venueSettings(r).maxParty || (r.closedDates || []).includes(date)) return [];
    const target = timeToIndex(time);
    return gridFor(r, date, guests, state.holds.get(r.name) || [])
        .filter(g => g.state === 'ok' || g.state === 'short')
        .map(g => ({ ...g, far: Math.abs(timeToIndex(g.time) - target) }))
        .sort((a, b) => a.far - b.far).slice(0, 3)
        .sort((a, b) => timeToIndex(a.time) - timeToIndex(b.time));
}

// The home photo comes from the admin page (app_settings/homepage) and shows on
// laptops. The site ships one in img/, so first-time visitors see it at once.
function watchHeroImage() {
    const box = $('hero-photo');
    const apply = (url) => { box.style.backgroundImage = bgUrl(url); };
    let cached = null;
    try { cached = localStorage.getItem('tawelty_hero_bg'); } catch { /* private mode */ }
    if (cached && /^https:\/\//.test(cached)) apply(cached);
    onSnapshot(doc(db, 'app_settings', 'homepage'), (snap) => {
        const url = snap.exists() ? snap.data().backgroundImage : '';
        if (url && /^https:\/\//.test(url)) {
            apply(url);
            try { localStorage.setItem('tawelty_hero_bg', url); } catch { /* private mode */ }
        }
    }, () => { /* keep the shipped photo if Firestore can't be reached */ });
}

// Cuisine tabs are built from the restaurants that are actually listed.
function renderCuisineChips() {
    const box = $('hero-pills');
    const seen = new Map();
    state.restaurants.forEach(r => { if (!isFan(r) && r.cuisine && !seen.has(r.cuisine)) seen.set(r.cuisine, L.cuisine(r)); });
    if (state.restaurants.some(isFan)) seen.set('__events', t('events'));
    box.hidden = seen.size < 2;
    box.innerHTML = [['', t('all')], ...seen].map(([v, label]) =>
        `<button type="button" class="chip ${v === '' ? 'active' : ''}" data-action="filterCuisine" data-cuisine="${esc(v)}">${esc(label)}</button>`).join('');
}

function fillFilterSelects() {
    const cuisines = new Map(), cities = new Set();
    state.restaurants.forEach(r => { if (r.cuisine) cuisines.set(r.cuisine, L.cuisine(r)); cities.add(r.city); });
    $('filter-cuisine').innerHTML = `<option value="All">${esc(t('allCuisines'))}</option>` +
        [...cuisines].map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
    $('filter-city').innerHTML = `<option value="All">${esc(t('allCities'))}</option>` +
        [...cities].map(c => `<option value="${esc(c)}">${esc(LANG === 'ar' ? (CITY_AR[c] || c) : c)}</option>`).join('');
}

const matchesText = (r, text) => {
    const q = text.trim().toLowerCase();
    if (!q) return true;
    return [r.name, r.nameAr, r.location, r.locationAr, r.cuisine, r.cuisineAr]
        .some(v => v && String(v).toLowerCase().includes(q));
};

function applyFilters() {
    const text = $('search-input').value, city = $('filter-city').value;
    const cuisine = $('filter-cuisine').value, price = $('filter-price').value;
    document.querySelectorAll('.chip').forEach(c => c.classList.toggle('active', c.dataset.cuisine === ''));
    state.shown = state.restaurants.filter(r =>
        matchesText(r, text) && (city === 'All' || r.city === city) &&
        (cuisine === 'All' || r.cuisine === cuisine) && (price === 'All' || r.price === price));
    renderList();
}

const placeText = (r) => [L.location(r), L.city(r)].filter(Boolean).join(sep);

function renderList() {
    const box = $('restaurant-list-container');
    if (!state.shown) return;
    if (!state.shown.length) { box.innerHTML = `<p class="list-empty">${esc(t('noRestaurants'))}</p>`; return; }
    const { date, guests } = state.want;
    const rows = state.shown.map(r => ({ r, times: isFan(r) || !state.holds ? null : nearestTimes(r) }));
    // Places with a free table first (closest to the wanted time), then the rest.
    const rank = (x) => (x.times === null ? 50 : x.times.length ? Math.min(...x.times.map(g => g.far)) : 99);
    if (state.holds) rows.sort((a, b) => rank(a) - rank(b));

    box.innerHTML = rows.map(({ r, times }) => {
        const id = esc(r.id);
        let foot;
        if (isFan(r)) {
            foot = `<button type="button" class="btn btn-dark full-row" data-action="book" data-id="${id}">${esc(L.button(r))}</button>`;
        } else if (state.holds === undefined) {
            foot = '<span class="time loading"></span>'.repeat(4);
        } else if (times === null) {
            foot = `<button type="button" class="btn btn-gold full-row" data-action="book" data-id="${id}">${esc(L.button(r))}</button>`;
        } else if (!times.length) {
            const why = guests > venueSettings(r).maxParty ? t('partyTooBig', { n: venueSettings(r).maxParty }) : t('nothingFree');
            foot = `<p class="card-none full-row">${esc(why)}</p><button type="button" class="btn btn-quiet full-row" data-action="book" data-id="${id}">${esc(t('otherTimes'))}</button>`;
        } else {
            foot = times.map(g => `<button type="button" class="time" data-action="book" data-id="${id}" data-time="${g.time}">${esc(timeText(g.time))}</button>`).join('') +
                `<button type="button" class="time more" data-action="book" data-id="${id}">${esc(t('more'))}</button>`;
        }
        return `
        <article class="card" data-action="openProfile" data-id="${id}">
            <div class="card-img" style="background-image:${bgUrl(r.image, PLACEHOLDER_IMG)}"></div>
            <div class="card-body">
                <div class="card-top"><h3><a href="?venue=${encodeURIComponent(r.name)}" data-action="openProfile" data-id="${id}">${esc(L.name(r))}</a></h3><span class="card-price">${esc(r.price)}</span></div>
                <div class="card-meta">${esc(L.cuisine(r) + sep + placeText(r))}</div>
                <div class="card-times">${foot}</div>
            </div>
        </article>`;
    }).join('');
}

// Addresses people can share:
//   ?restaurant=Askim  → opens the booking form (old links keep working)
//   ?venue=Askim       → opens the restaurant's page
//   ?booking=<code>    → opens My bookings with that booking
function openFromAddress() {
    const params = new URLSearchParams(location.search);
    const find = (v) => v && state.restaurants.find(r =>
        r.id === v || r.name.toLowerCase() === v.toLowerCase() || (r.nameAr && r.nameAr === v));
    const booking = params.get('booking');
    if (booking && BOOKING_ID_RE.test(booking)) {
        saveBookingId(booking);
        history.replaceState(null, '', location.pathname);
        openManage();
        return;
    }
    const toBook = find(params.get('restaurant'));
    if (toBook) { openBooking(toBook); return; }
    const toShow = find(params.get('venue'));
    if (toShow) {
        history.replaceState(null, '', location.pathname);
        openProfile(toShow.id);
    }
}

// ==========================================
// RESTAURANT PAGE
// ==========================================
async function openProfile(id, { push = true } = {}) {
    const r = state.restaurants.find(x => x.id === id);
    if (!r) return;
    state.profileId = id;
    const s = venueSettings(r);
    $('profile-overlay').classList.add('open');
    $('profile-overlay').scrollTop = 0;
    $('profile-reserve-bar').style.display = 'block';
    document.body.classList.add('profile-open');
    document.body.style.overflow = 'hidden';
    if (push) history.pushState({ profile: id }, '', `?venue=${encodeURIComponent(r.name)}`);
    document.title = `${L.name(r)} · ${t('siteName')}`;

    // A gallery photo of the room makes a better cover than a logo.
    const photos = [...new Set([...(r.gallery || []), r.image].map(u => safeUrl(u)).filter(Boolean))];
    state.profilePhotos = photos;
    $('profile-hero-img').style.backgroundImage = bgUrl(photos[0], PLACEHOLDER_IMG);
    show('profile-photos-btn', photos.length > 0, 'flex');
    show('profile-gallery-section', photos.length > 1, 'block');
    $('profile-gallery').innerHTML = photos.map((img, i) =>
        `<button type="button" style="background-image:${bgUrl(img)}" data-action="thumb" data-index="${i}" aria-label="${esc(t('photo'))} ${i + 1}"></button>`).join('');

    $('profile-name').textContent = L.name(r);
    const alt = L.altName(r);
    $('profile-alt').textContent = alt === L.name(r) ? '' : alt;
    $('profile-alt').lang = LANG === 'ar' ? 'en' : 'ar';
    $('profile-meta').innerHTML = `${esc(L.cuisine(r) + sep + placeText(r) + sep + r.price)}<br>${esc(hoursText(s))}`;
    const desc = L.description(r);
    show('profile-description', !!desc, 'block');
    $('profile-description').textContent = desc;

    const menuImgs = (r.menuImages || []).map(u => safeUrl(u)).filter(Boolean);
    const menuLink = safeUrl(r.menuPdfUrl);
    state.menuPhotos = menuImgs;
    show('profile-menu-section', !!(menuImgs.length || menuLink), 'block');
    $('profile-menu-images').innerHTML =
        menuImgs.map((img, i) => `<img src="${img}" alt="${esc(t('menu'))} ${i + 1}" data-action="menuImg" data-index="${i}" loading="lazy">`).join('') +
        (menuLink ? `<a href="${menuLink}" target="_blank" rel="noopener" class="btn btn-quiet">${esc(t('viewMenu'))}</a>` : '');

    const phone = String(r.phone || '').replace(/[^\d+]/g, '');
    const mapUrl = safeUrl(r.mapUrl);
    const quick = [];
    if (menuImgs.length || menuLink) quick.push(`<button type="button" data-action="toMenu">${esc(t('menu'))}</button>`);
    if (mapUrl) quick.push(`<a href="${mapUrl}" target="_blank" rel="noopener">${esc(t('map'))}</a>`);
    if (phone) quick.push(`<a href="tel:${esc(phone)}">${esc(t('call'))}</a>`);
    $('profile-quick').innerHTML = quick.join('');
    show('profile-quick', quick.length > 0, 'flex');

    ['profile-reserve-btn', 'profile-change'].forEach(b => { $(b).dataset.id = r.id; });
    $('profile-reserve-btn').textContent = L.button(r);
    renderProfileTimes(r);
    setStructuredData(r, s, phone);
    loadReviews(r);
}

function renderProfileTimes(r) {
    const { date, guests, time } = state.want;
    const usable = !isFan(r) && state.holds;
    show('profile-times-section', !!usable, 'block');
    if (!usable) return;
    $('profile-times-title').textContent = `${dayText(date)}${sep}${guestsText(guests)}`;
    const box = $('profile-times');
    if (guests > venueSettings(r).maxParty) { box.innerHTML = `<div class="grid-msg">${esc(t('partyTooBig', { n: venueSettings(r).maxParty }))}</div>`; return; }
    const closed = (r.closedDates || []).includes(date);
    const target = timeToIndex(time);
    const list = closed ? [] : gridFor(r, date, guests, state.holds.get(r.name) || [])
        .filter(g => g.state === 'ok' || g.state === 'short' || g.state === 'full')
        .sort((a, b) => Math.abs(timeToIndex(a.time) - target) - Math.abs(timeToIndex(b.time) - target)).slice(0, 8)
        .sort((a, b) => timeToIndex(a.time) - timeToIndex(b.time));
    box.innerHTML = list.length ? list.map(g => timeButton(g, { action: 'book', id: r.id })).join('')
        : `<div class="grid-msg">${esc(t('nothingFree'))}</div>`;
}

function hideProfile() {
    $('profile-overlay').classList.remove('open');
    $('profile-reserve-bar').style.display = 'none';
    document.body.classList.remove('profile-open');
    document.body.style.overflow = '';
    document.title = t('pageTitle');
    state.profileId = null;
    $('ld-restaurant')?.remove();
}

function closeProfile() {
    if (history.state && history.state.profile) { history.back(); return; }
    hideProfile();
}

window.addEventListener('popstate', (e) => {
    if ($('img-viewer').classList.contains('open')) closeImgViewer();
    document.querySelectorAll('.modal').forEach(m => { if (m.style.display === 'block') closeModal(m.id); });
    if (e.state && e.state.profile) { openProfile(e.state.profile, { push: false }); return; }
    if (state.profileId) hideProfile();
    if (!(e.state && e.state.book) && $('booking-page').classList.contains('active-section')) showHome();
});

// Restaurant details for search engines (schema.org), added while a profile is open.
function setStructuredData(r, s, phone) {
    let el = $('ld-restaurant');
    if (!el) {
        el = document.createElement('script');
        el.type = 'application/ld+json';
        el.id = 'ld-restaurant';
        document.head.appendChild(el);
    }
    const data = {
        '@context': 'https://schema.org',
        '@type': 'Restaurant',
        name: L.name(r),
        servesCuisine: L.cuisine(r),
        priceRange: r.price,
        address: { '@type': 'PostalAddress', streetAddress: L.location(r), addressLocality: r.city, addressCountry: 'SY' },
        url: `${location.origin}${location.pathname}?venue=${encodeURIComponent(r.name)}`,
        acceptsReservations: true,
    };
    if (phone) data.telephone = phone;
    if (/^https:/.test(r.image || '')) data.image = r.image;
    if (L.description(r)) data.description = L.description(r);
    // JSON inside <script> must not contain "</": escape "<".
    el.textContent = JSON.stringify(data).replace(/</g, '\\u003c');
}

// Reviews now live in the public "reviews" collection (first name, rating,
// text). The staff portal publishes them there from the private booking.
async function loadReviews(r) {
    const section = $('profile-reviews-section');
    section.style.display = 'none';
    try {
        const snap = await getDocs(query(collection(db, 'reviews'), where('restaurant', '==', r.name)));
        if (state.profileId !== r.id || snap.empty) return;
        const reviews = [];
        snap.forEach(d => reviews.push(d.data()));
        reviews.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
        const total = reviews.reduce((sum, rv) => sum + (Number(rv.rating) || 0), 0);
        const avg = total / reviews.length;
        $('profile-reviews-summary').innerHTML = `
            <div class="rev-score">${avg.toFixed(1)}</div>
            <div><div class="stars" role="img" aria-label="${avg.toFixed(1)} / 5">${'★'.repeat(Math.round(avg))}</div>
            <div class="rev-count">${esc(reviews.length === 1 ? t('oneReview') : t('nReviews', { n: reviews.length }))}${sep}${esc(t('verifiedVisits'))}</div></div>`;
        $('profile-reviews-list').innerHTML = reviews.map(rv => {
            const stars = Math.max(0, Math.min(5, Number(rv.rating) || 0));
            const when = rv.createdAt?.toDate ? formatDate(rv.createdAt.toDate().toISOString().slice(0, 10), LANG, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
            return `<div class="rev"><div class="rev-top"><span>${esc(rv.firstName || t('guest'))}</span><span class="rev-date">${esc(when)}</span></div>
                <div class="stars" role="img" aria-label="${stars} / 5">${'★'.repeat(stars)}</div>${rv.text ? `<div>${esc(rv.text)}</div>` : ''}</div>`;
        }).join('');
        section.style.display = 'block';
    } catch (e) { console.warn('Reviews unavailable', e); }
}

// ── IMAGE VIEWER (swipe, arrows, Escape) ──
const viewer = { images: [], index: 0, touchX: 0 };

function openImgViewer(images, index = 0) {
    viewer.images = images;
    viewer.index = Math.max(0, Math.min(index, images.length - 1));
    renderViewer();
    $('img-viewer').classList.add('open');
    document.body.style.overflow = 'hidden';
}

function renderViewer() {
    const img = $('img-viewer-img');
    img.style.opacity = '0';
    setTimeout(() => { img.src = viewer.images[viewer.index] || ''; img.style.opacity = '1'; }, 80);
    const many = viewer.images.length > 1;
    $('img-viewer-dots').innerHTML = many
        ? viewer.images.map((_, i) => `<div class="img-viewer-dot ${i === viewer.index ? 'active' : ''}"></div>`).join('')
        : '';
    document.querySelector('.img-viewer-prev').style.display = many ? 'flex' : 'none';
    document.querySelector('.img-viewer-next').style.display = many ? 'flex' : 'none';
}

function viewerNav(dir) {
    viewer.index = (viewer.index + dir + viewer.images.length) % viewer.images.length;
    renderViewer();
}

function closeImgViewer() {
    $('img-viewer').classList.remove('open');
    // The profile behind the viewer keeps the page from scrolling.
    document.body.style.overflow = state.profileId ? 'hidden' : '';
}

function setupViewer() {
    const el = $('img-viewer');
    document.addEventListener('keydown', (e) => {
        if (el.classList.contains('open')) {
            if (e.key === 'ArrowRight') viewerNav(LANG === 'ar' ? -1 : 1);
            if (e.key === 'ArrowLeft') viewerNav(LANG === 'ar' ? 1 : -1);
            if (e.key === 'Escape') closeImgViewer();
        } else if (e.key === 'Escape') {
            const open = [...document.querySelectorAll('.modal')].find(m => m.style.display === 'block');
            if (open) closeModal(open.id);
            else if (state.profileId) closeProfile();
        }
    });
    el.addEventListener('touchstart', (e) => { viewer.touchX = e.touches[0].clientX; }, { passive: true });
    el.addEventListener('touchend', (e) => {
        const diff = viewer.touchX - e.changedTouches[0].clientX;
        if (Math.abs(diff) > 50) viewerNav((diff > 0 ? 1 : -1) * (LANG === 'ar' ? -1 : 1));
    }, { passive: true });
    el.addEventListener('click', (e) => { if (e.target === el) closeImgViewer(); });
}

// ==========================================
// BOOKING FORM (one screen)
// ==========================================
function openBooking(r, time = '') {
    const address = state.profileId ? location.pathname : location.href;
    if (state.profileId) { hideProfile(); history.replaceState({ book: r.id }, '', address); }
    else if (!(history.state && history.state.book)) history.pushState({ book: r.id }, '', address);

    state.current = r;
    state.settings = venueSettings(r);
    state.date = state.want.date;
    state.guests = Math.min(state.want.guests, state.settings.maxParty);
    state.time = '';
    state.hours = 0;
    state.match = null;
    state.preferred = time;
    state.allTimes = false;

    $('selected-restaurant-title').textContent = L.name(r);
    $('selected-restaurant-sub').textContent = L.cuisine(r) + sep + placeText(r);
    $('note').value = '';
    $('date').min = firstNight();
    $('date').value = '';
    $('btn-send').disabled = false;
    $('btn-send').textContent = t('sendBooking');
    show('step1', true, 'block');
    show('step3', false);
    const fan = isFan(r);
    show('day-part', !fan, 'block');
    $('times-label').textContent = t(fan ? 'whichEvent' : 'whatTime');
    renderSizes();
    if (fan) loadMatchCards(); else { renderDays(); updateTimeSlots(); }
    updateSummary();
    showSection('booking-page');
    setNav('');
}

function renderSizes() {
    const max = Math.min(state.settings.maxParty, state.match ? state.match.left : 99);
    const quick = Math.min(6, max);
    let html = '';
    for (let n = 1; n <= quick; n++) {
        html += `<button type="button" class="pick ${state.guests === n ? 'selected' : ''}" data-action="pickSize" data-n="${n}" aria-pressed="${state.guests === n}">${n}</button>`;
    }
    if (max > 6) {
        let opts = `<option value="">7+</option>`;
        for (let n = 7; n <= max; n++) opts += `<option value="${n}" ${state.guests === n ? 'selected' : ''}>${n}</option>`;
        html += `<select class="pick ${state.guests > 6 ? 'selected' : ''}" id="size-more" aria-label="${esc(t('moreGuests'))}">${opts}</select>`;
    }
    $('sizes').innerHTML = html;
}

function pickSize(n) {
    if (!n) return;
    state.guests = n;
    renderSizes();
    if (!isFan(state.current)) { state.preferred = state.time || state.preferred; updateTimeSlots(); }
    updateSummary();
}

// The first day that can be booked here: last night, if the place is still open.
const firstNight = () => currentNight(state.settings).date;

function renderDays() {
    const today = firstNight();
    const closed = state.current.closedDates || [];
    let html = '';
    for (let i = 0; i < 14; i++) {
        const d = addDays(today, i);
        const label = i < 2 || d === damascusDateStr() ? dayText(d) : formatDate(d, LANG, { weekday: 'short' });
        html += `<button type="button" class="pick ${state.date === d ? 'selected' : ''}" data-action="pickDay" data-date="${d}" aria-pressed="${state.date === d}" aria-label="${esc(dayText(d, true))}" ${closed.includes(d) ? 'disabled' : ''}><span>${esc(label)}</span><b>${Number(d.slice(8))}</b></button>`;
    }
    $('days').innerHTML = html;
    const sel = $('days').querySelector('.selected');
    if (sel) requestAnimationFrame(() => { const b = $('days'); b.scrollLeft += sel.getBoundingClientRect().left - b.getBoundingClientRect().left - b.clientWidth / 2 + sel.offsetWidth / 2; });
}

function pickDay(date) {
    if (!date) return;
    if (date < firstNight()) { notify(t('pastDate')); $('date').value = ''; return; }
    state.preferred = state.time || state.preferred;
    state.date = date;
    if (date <= addDays(firstNight(), 13)) $('date').value = '';
    renderDays();
    updateTimeSlots();
}

function gridMessage(text, cls = '') {
    $('time-grid').innerHTML = `<div class="grid-msg ${cls}">${esc(text)}</div>`;
}

async function readSlots(filters) {
    const snap = await getDocs(query(collection(db, 'slots'), ...filters.map(([f, v]) => where(f, '==', v))));
    const out = [];
    snap.forEach(d => out.push(d.data()));
    return out;
}

// One night's holds, including the hours after midnight.
async function readNight(filters, date) {
    const [day, next] = await Promise.all([date, addDays(date, 1)].map(d => readSlots([...filters, ['date', d]])));
    return holdsForNight(day, next);
}

// One time in a grid. action 'selectSlot' picks it here; 'book' opens the form with it.
function timeButton(g, { action = 'selectSlot', id = '' } = {}) {
    const label = esc(timeText(g.time));
    if (g.state === 'past') return '';
    if (g.state === 'blocked') return `<span class="time off" style="display:flex;align-items:center;justify-content:center;" title="${esc(t('reservedCall'))}">${label}</span>`;
    const data = `data-time="${g.time}" data-hours="${g.hours}" ${id ? `data-id="${esc(id)}"` : ''}`;
    if (g.state === 'full') return `<button type="button" class="time wait" data-action="${action === 'book' ? 'book' : 'waitlistSlot'}" ${data}>${label}<small>${esc(t('waitlist'))}</small></button>`;
    return `<button type="button" class="time ${g.state === 'short' ? 'short' : ''}" data-action="${action}" ${data} aria-pressed="false">${label}${g.state === 'short' ? `<small>${esc(hoursLabel(g.hours))}</small>` : ''}</button>`;
}

// Reads the restaurant and the day's bookings fresh, so a table taken (or a time
// blocked) a minute ago counts.
async function freshGrid() {
    const { current: r, date, guests } = state;
    const [snap, holds] = await Promise.all([getDoc(doc(db, 'restaurants', r.id)), readNight([['restaurant', r.name]], date)]);
    const latest = snap.exists() ? { ...r, ...snap.data() } : r;
    if ((latest.closedDates || []).includes(date)) return null;
    return gridFor(latest, date, guests, holds);
}

let gridRun = 0;
async function updateTimeSlots() {
    const run = ++gridRun;
    state.time = '';
    state.hours = 0;
    updateSummary();
    gridMessage(t('checking'));
    try {
        const grid = await freshGrid();
        if (run !== gridRun) return; // the guest changed something meanwhile
        if (!grid) return gridMessage(`${t('dayPaused')} ${t('pickAnotherDay')}`, 'error');
        const open = grid.filter(g => g.state !== 'past');
        if (!open.length) return gridMessage(t('noTimesLeft'));
        // A long day starts with the times around the one the guest wants.
        const target = timeToIndex(state.preferred || state.want.time);
        const far = (g) => Math.abs(timeToIndex(g.time) - target);
        const few = open.length > 12 && !state.allTimes;
        const list = few ? [...open].sort((a, b) => far(a) - far(b)).slice(0, 9).sort((a, b) => timeToIndex(a.time) - timeToIndex(b.time)) : open;
        $('time-grid').innerHTML = list.map(g => timeButton(g)).join('') +
            (few ? `<button type="button" class="link all-times" data-action="allTimes">${esc(t('allTimes'))}</button>` : '') +
            (list.some(g => timeToIndex(g.time) >= 48) ? `<p class="grid-hint">${esc(t('afterMidnight', { day: formatDate(addDays(state.date, 1), LANG, { weekday: 'long' }) }))}</p>` : '') +
            (list.some(g => g.state === 'short') ? `<p class="grid-hint">${esc(t('shortHint'))}</p>` : '') +
            (list.some(g => g.state === 'full') ? `<p class="grid-hint">${esc(t('waitlistHint'))}</p>` : '') +
            (list.some(g => g.state === 'blocked') ? `<p class="grid-hint">${esc(t('someReserved'))}</p>` : '');
        const want = state.preferred && $('time-grid').querySelector(`[data-action="selectSlot"][data-time="${state.preferred}"]`);
        if (want) selectSlot(want);
    } catch (e) {
        console.error(e);
        if (run === gridRun) gridMessage(t('networkError'), 'error');
    }
}

function selectSlot(el) {
    document.querySelectorAll('#time-grid .time').forEach(d => { d.classList.remove('selected'); if (d.hasAttribute('aria-pressed')) d.setAttribute('aria-pressed', 'false'); });
    el.classList.add('selected');
    el.setAttribute('aria-pressed', 'true');
    state.time = el.dataset.time;
    state.preferred = state.time;
    state.hours = Number(el.dataset.hours) || state.settings.duration;
    updateSummary();
}

// ── EVENTS (fan zones) ──
async function loadMatchCards() {
    const r = state.current;
    gridMessage(t('loadingMatches'));
    try {
        const [snap, holds] = await Promise.all([getDocs(collection(db, 'restaurants', r.id, 'matches')), readSlots([['restaurant', r.name]])]);
        if (state.current !== r) return;
        const today = damascusDateStr(), now = damascusMinutes();
        const taken = seatsByMatch(holds);
        const upcoming = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(m => {
            if (m.date !== today) return m.date > today;
            const [h, min] = String(m.time).split(':').map(Number);
            return h * 60 + (min || 0) > now;
        }).sort((a, b) => a.date === b.date ? String(a.time).localeCompare(String(b.time)) : String(a.date).localeCompare(String(b.date)));
        if (!upcoming.length) return gridMessage(t('noUpcomingMatches'));
        $('time-grid').innerHTML = upcoming.map(m => {
            const capacity = Number(m.capacity) || 0;
            const left = capacity - (taken[m.id] || 0);
            const title = `${m.emoji || ''} ${m.team1 || ''}${m.team2 ? ` ${t('vs')} ${m.team2}` : ''}`.trim();
            const info = `<span><b>${esc(title)}</b><span>${esc(dayText(m.date))}${sep}${esc(timeText(m.time))}</span></span>`;
            if (left <= 0) {
                return `<div class="event">${info}<button type="button" class="btn btn-quiet" data-action="waitlistMatch" data-date="${esc(m.date)}" data-time="${esc(m.time)}">${esc(t('joinWaitlist'))}</button></div>`;
            }
            const low = left / (capacity || 1) <= 0.2;
            return `<button type="button" class="event" data-action="selectMatch" aria-pressed="false" data-id="${esc(m.id)}" data-title="${esc(title)}" data-date="${esc(m.date)}" data-time="${esc(m.time)}" data-left="${left}">${info}<span class="left ${low ? 'low' : ''}">${esc(low ? t('onlyLeft', { n: left }) : t('available'))}</span></button>`;
        }).join('');
    } catch (e) {
        console.error(e);
        gridMessage(t('networkError'), 'error');
    }
}

function selectMatch(el) {
    document.querySelectorAll('button.event').forEach(c => { c.classList.remove('selected'); c.setAttribute('aria-pressed', 'false'); });
    el.classList.add('selected');
    el.setAttribute('aria-pressed', 'true');
    state.match = { id: el.dataset.id, name: el.dataset.title, left: Number(el.dataset.left) || 1 };
    state.date = el.dataset.date;
    state.time = el.dataset.time;
    state.hours = 3;
    const max = Math.min(state.match.left, state.settings.maxParty);
    if (state.guests > max) { state.guests = max; notify(t('onlyLeft', { n: max })); }
    renderSizes();
    updateSummary();
}

const hoursLabel = (h) => (h === 1 ? t('oneHour') : h === 2 && S.twoHours ? S.twoHours : t('nHours', { n: h }));

function summaryHtml() {
    const { time, date, guests, match, hours } = state;
    if (!time) return `${esc(guestsText(guests))}${isFan(state.current) ? '' : sep + esc(dayText(date, true))}<span>${esc(t(isFan(state.current) ? 'pickMatch' : 'pickTime'))}</span>`;
    const line = `${esc(whenText(date, time))}${sep}${esc(guestsText(guests))}`;
    if (match) return `${line}<span>${esc(match.name)}</span>`;
    // A booking close to closing time doesn't promise a table after closing.
    const end = Math.min(timeToIndex(time) + Math.round(hours * 2), Math.round(state.settings.close * 2));
    return end > timeToIndex(time) ? `${line}<span>${esc(t('until', { time: timeText(indexToTime(end)) }))}</span>` : line;
}
function updateSummary() { if (state.current) $('book-sum').innerHTML = summaryHtml(); }

// Points at the first thing missing.
function complain(id, text) {
    notify(text);
    const el = $(id);
    if (el.classList.contains('input')) {
        el.classList.add('bad');
        el.addEventListener('input', () => el.classList.remove('bad'), { once: true });
        el.focus();
    }
    el.scrollIntoView({ block: 'center' });
}
const phoneProblem = (p) => t(p.reason === 'syria' ? 'badSyrianPhone' : 'badPhone');

async function submitBooking() {
    const r = state.current;
    const fan = isFan(r);
    if (!state.time) return complain('times-label', t(fan ? 'pickMatch' : 'pickTime'));
    const name = $('name').value.trim();
    if (!name) return complain('name', t('enterName'));
    const phone = checkPhone($('phone-code').value, $('phone').value);
    if (!phone.ok) return complain('phone', phoneProblem(phone));

    const btn = $('btn-send');
    btn.disabled = true;
    btn.textContent = t('sending');
    const ready = () => { btn.disabled = false; btn.textContent = t('sendBooking'); };
    try {
        // Someone may have taken the last table while the form was being filled in.
        if (!fan) {
            const grid = await freshGrid();
            const g = grid && grid.find(x => x.time === state.time);
            if (!g || (g.state !== 'ok' && g.state !== 'short')) {
                ready();
                await updateTimeSlots();
                return complain('times-label', t('justTaken'));
            }
            if (g.hours < state.hours) { state.hours = g.hours; updateSummary(); }
        }
        const resRef = doc(collection(db, 'reservations'));   // id made here, used as the private booking code
        const booking = {
            restaurant: r.name,
            name: name.slice(0, 80),
            phone: phone.full,
            ...realSlot(state.date, state.time),   // 1 AM is saved under its true date
            persons: state.guests,
            duration: state.hours || state.settings.duration,
            status: 'Pending',
            lang: LANG,
            createdAt: serverTimestamp(),
        };
        const note = $('note').value.trim().slice(0, 300);
        if (note) booking.note = note;
        if (state.match) {
            booking.matchId = state.match.id;
            booking.matchName = state.match.name.slice(0, 120);
            booking.venueType = 'fanzone';
        }
        const slotId = await slotIdFor(resRef.id);
        booking.slotId = slotId;
        const batch = writeBatch(db);
        batch.set(doc(db, 'slots', slotId), { ...slotDataFrom(booking), createdAt: serverTimestamp() });
        batch.set(resRef, booking);
        await batch.commit();

        saveBookingId(resRef.id);
        $('booking-link').value = bookingLink(resRef.id);
        $('booking-code').textContent = resRef.id;
        $('copy-link-btn').textContent = t('copy');
        $('done-sum').innerHTML = `${esc(L.name(r))}<br>${esc(whenText(state.date, state.time))}${sep}${esc(guestsText(state.guests))}${state.match ? `<br>${esc(state.match.name)}` : ''}`;
        show('step1', false);
        show('step3', true, 'block');
        window.scrollTo(0, 0);
        $('sent-title').focus({ preventScroll: true });
        loadHolds().then(renderList);
    } catch (e) {
        console.error(e);
        notify(t('bookingFailed'));
        ready();
    }
}

const bookingLink = (id) => `${location.origin}${location.pathname}?booking=${id}`;

// ==========================================
// MY BOOKINGS
// ==========================================
// Bookings are no longer looked up by phone number (anyone could type someone
// else's number). A booking opens with its private code instead: it is saved on
// this device when booked, and it is in the link the restaurant sends on WhatsApp.
function savedBookingIds() {
    try { return JSON.parse(localStorage.getItem(BOOKINGS_KEY) || '[]').filter(id => BOOKING_ID_RE.test(id)); }
    catch { return []; }
}
function saveBookingId(id) {
    const ids = savedBookingIds().filter(x => x !== id);
    ids.unshift(id);
    localStorage.setItem(BOOKINGS_KEY, JSON.stringify(ids.slice(0, 30)));
}
function forgetBookingId(id) {
    localStorage.setItem(BOOKINGS_KEY, JSON.stringify(savedBookingIds().filter(x => x !== id)));
}

function addBookingFromInput() {
    const raw = $('booking-code-input').value.trim();
    const m = raw.match(/[?&]booking=([A-Za-z0-9]{20})/) || raw.match(/^([A-Za-z0-9]{20})$/);
    if (!m) return notify(t('badBookingCode'));
    saveBookingId(m[1]);
    $('booking-code-input').value = '';
    renderMyBookings();
}

async function renderMyBookings() {
    const list = $('user-bookings-list');
    const ids = savedBookingIds();
    if (!ids.length) {
        list.innerHTML = `<img class="empty-art" src="img/logo-mark.png" alt=""><p class="list-empty">${esc(t('noSavedBookings'))}</p>`;
        return;
    }
    list.innerHTML = `<div class="list-empty">${esc(t('loadingBookings'))}</div>`;
    const cards = await Promise.all(ids.map(async (id) => {
        try {
            const snap = await getDoc(doc(db, 'reservations', id));
            if (!snap.exists()) { forgetBookingId(id); return ''; }
            const d = snap.data();
            const r = state.restaurants.find(x => x.name === d.restaurant);
            const title = r ? L.name(r) : d.restaurant;
            const cancelled = d.archived || d.status === 'Declined' || d.status === 'Cancelled';
            // Shown under the night it belongs to, by that restaurant's hours.
            const hours = venueSettings(r || {});
            const night = nightOf(d.date, d.time, hours);
            const past = night.date < currentNight(hours, 1).date;
            let status, cls = 'no';
            if (d.archived) status = t('statusCancelled');
            else if (d.status === 'Declined') status = t('statusDeclined');
            else if (['Accepted', 'Seated', 'Finished'].includes(d.status)) { status = t('statusConfirmed'); cls = 'ok'; }
            else if (d.status === 'No-Show') status = t('statusNoShow');
            else { status = t('statusPending'); cls = ''; }

            let action = '';
            if (!cancelled && !past && (d.status === 'Pending' || d.status === 'Accepted')) {
                action = `<button type="button" class="btn btn-quiet" data-action="cancelBooking" data-id="${id}">${esc(t('cancelBooking'))}</button>`;
            } else if (!cancelled && past && ['Accepted', 'Seated', 'Finished'].includes(d.status)) {
                action = d.isReviewed
                    ? `<span>${esc(t('yourRating', { n: d.rating }))}</span>`
                    : `<button type="button" class="btn btn-gold" data-action="openReview" data-id="${id}" data-title="${esc(title)}">${esc(t('leaveReview'))}</button>`;
            }
            return `
            <article class="ticket">
                <div class="ticket-top"><h3>${esc(title)}</h3><span class="status ${cls}">${esc(status)}</span></div>
                ${d.matchName ? `<p>${esc(d.matchName)}</p>` : ''}
                <p>${esc(whenText(night.date, night.time))}</p>
                <p class="muted">${esc(guestsText(d.persons))}</p>
                <div class="ticket-actions">${action}<button type="button" class="link" data-action="forgetBooking" data-id="${id}">${esc(t('removeFromDevice'))}</button></div>
            </article>`;
        } catch (e) {
            // No connection (or a Firestore hiccup): keep the code. It is the guest's
            // only way back to this booking. Only a missing booking is dropped (above).
            console.warn(e);
            return `<div class="ticket"><p>${esc(t('networkError'))}</p></div>`;
        }
    }));
    const html = cards.join('');
    list.innerHTML = html || `<img class="empty-art" src="img/logo-mark.png" alt=""><p class="list-empty">${esc(t('noSavedBookings'))}</p>`;
}

async function cancelBooking(id) {
    if (!confirm(t('confirmCancel'))) return;
    try {
        await updateDoc(doc(db, 'reservations', id), { archived: true, cancelledBy: 'guest', cancelledAt: serverTimestamp() });
        notify(t('cancelled'));
    } catch (e) {
        console.error(e);
        notify(t('cancelFailed'));
    }
    renderMyBookings();
}

function openReview(el) {
    $('review-booking-id').value = el.dataset.id;
    $('review-res-name').textContent = el.dataset.title;
    setRating(5);
    openModal('review-modal');
}

function closeReview() {
    closeModal('review-modal');
    $('review-text').value = '';
}

function setRating(n) {
    $('review-rating').value = String(n);
    document.querySelectorAll('#rate button').forEach(b => {
        b.classList.toggle('on', Number(b.dataset.n) <= n);
        b.setAttribute('aria-pressed', String(Number(b.dataset.n) === n));
    });
}

async function submitReview() {
    const id = $('review-booking-id').value;
    try {
        await updateDoc(doc(db, 'reservations', id), {
            isReviewed: true,
            rating: parseInt($('review-rating').value, 10),
            reviewText: $('review-text').value.trim().slice(0, 500),
            reviewDate: serverTimestamp(),
        });
        notify(t('thanksReview'));
        closeReview();
        renderMyBookings();
    } catch (e) {
        console.error(e);
        notify(t('reviewFailed'));
    }
}

// ==========================================
// WAITLIST
// ==========================================
function openWaitlist(date, time, persons, hours) {
    const r = state.current;
    state.waitlist = { date, time, persons, hours };
    $('wl-slot-display').textContent = t('waitlistSlot', {
        place: L.name(r), date: dayText(date, true), time: timeText(time) + nightNote(date, time, LANG), guests: guestsText(persons),
    });
    $('wl-name').value = $('name').value || '';
    $('wl-phone').value = $('phone').value || '';
    $('wl-code').value = $('phone-code').value;
    show('wl-form', true, 'block');
    show('wl-success', false);
    const btn = $('wl-submit-btn');
    btn.disabled = false;
    btn.textContent = t('addToWaitlist');
    openModal('waitlist-modal');
}

async function submitWaitlist() {
    const name = $('wl-name').value.trim();
    if (!name) return complain('wl-name', t('enterName'));
    const phone = checkPhone($('wl-code').value, $('wl-phone').value);
    if (!phone.ok) return complain('wl-phone', phoneProblem(phone));
    const btn = $('wl-submit-btn');
    btn.textContent = t('adding');
    btn.disabled = true;
    const w = state.waitlist;
    try {
        await addDoc(collection(db, 'waitlist'), {
            restaurant: state.current.name,
            name: name.slice(0, 80),
            phone: phone.full,
            ...realSlot(w.date, w.time),
            persons: w.persons,
            duration: w.hours,
            contacted: false,
            lang: LANG,
            createdAt: serverTimestamp(),
        });
        show('wl-form', false);
        show('wl-success', true, 'block');
    } catch (e) {
        console.error(e);
        notify(t('waitlistFailed'));
        btn.textContent = t('addToWaitlist');
        btn.disabled = false;
    }
}

// ==========================================
// JOIN US (restaurant sign-up requests)
// ==========================================
function openJoinUs() {
    ['join-name', 'join-name-ar', 'join-cuisine', 'join-location', 'join-owner', 'join-phone', 'join-email', 'join-message']
        .forEach(id => { $(id).value = ''; });
    $('join-type').value = 'Restaurant';
    $('join-city').value = 'Damascus';
    $('join-code').value = '963';
    show('join-form', true, 'block');
    show('join-success', false);
    const btn = $('join-submit-btn');
    btn.textContent = t('sendRequest');
    btn.disabled = false;
    openModal('join-modal');
}

async function submitJoinRequest() {
    const v = (id) => $(id).value.trim();
    const name = v('join-name'), nameAr = v('join-name-ar');
    if (!name && !nameAr) return complain(LANG === 'ar' ? 'join-name-ar' : 'join-name', t('enterBusiness'));
    if (!v('join-location')) return complain('join-location', t('enterArea'));
    if (!v('join-owner')) return complain('join-owner', t('enterOwner'));
    const phone = checkPhone($('join-code').value, v('join-phone'));
    if (!phone.ok) return complain('join-phone', phoneProblem(phone));

    const btn = $('join-submit-btn');
    btn.textContent = t('sending');
    btn.disabled = true;
    try {
        await addDoc(collection(db, 'signup_requests'), {
            name: (name || nameAr).slice(0, 100), nameAr: nameAr.slice(0, 100),
            type: $('join-type').value, cuisine: v('join-cuisine').slice(0, 100),
            city: $('join-city').value, location: v('join-location').slice(0, 150),
            ownerName: v('join-owner').slice(0, 100), phone: phone.full,
            email: v('join-email').slice(0, 150), message: v('join-message').slice(0, 1000),
            status: 'pending', lang: LANG, createdAt: serverTimestamp(),
        });
        show('join-form', false);
        show('join-success', true, 'block');
    } catch (e) {
        console.error(e);
        notify(t('requestFailed'));
        btn.textContent = t('sendRequest');
        btn.disabled = false;
    }
}

// ==========================================
// WIRING
// ==========================================
const byId = (el) => state.restaurants.find(r => r.id === el.dataset.id);
const toList = () => $('home-title').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });

bindActions({
    goHome: (el, e) => { e.preventDefault(); if (state.profileId) hideProfile(); goHome(); },
    openManage: () => { if (state.profileId) hideProfile(); openManage(); },
    openSearch: () => { openModal('search-modal'); $('search-input').focus({ preventScroll: true }); },
    closeSearch: () => { closeModal('search-modal'); if (!$('home-page').classList.contains('active-section')) goHome(); toList(); },
    openJoinUs,
    closeJoinUs: () => closeModal('join-modal'),
    submitJoinRequest,
    findTable: async () => { await finderChanged(); toList(); },
    filterCuisine: (el) => {
        document.querySelectorAll('.chip').forEach(c => c.classList.toggle('active', c === el));
        const c = el.dataset.cuisine;
        state.shown = state.restaurants.filter(r => c === '' || (c === '__events' ? isFan(r) : r.cuisine === c && !isFan(r)));
        renderList();
    },
    openProfile: (el, e) => { e.preventDefault(); openProfile(el.dataset.id); },
    closeProfile,
    book: (el) => { const r = byId(el); if (r) openBooking(r, el.dataset.time || ''); },
    toMenu: () => $('profile-menu-section').scrollIntoView({ behavior: 'smooth' }),
    thumb: (el) => openImgViewer(state.profilePhotos, Number(el.dataset.index)),
    heroPhoto: () => { if (state.profilePhotos?.length) openImgViewer(state.profilePhotos, 0); },
    menuImg: (el) => openImgViewer(state.menuPhotos, Number(el.dataset.index)),
    closeImgViewer,
    viewerPrev: () => viewerNav(-1),
    viewerNext: () => viewerNav(1),
    pickSize: (el) => pickSize(Number(el.dataset.n)),
    pickDay: (el) => pickDay(el.dataset.date),
    allTimes: () => { state.allTimes = true; state.preferred = state.time || state.preferred; updateTimeSlots(); },
    selectSlot,
    selectMatch,
    waitlistSlot: (el) => openWaitlist(state.date, el.dataset.time, state.guests, Number(el.dataset.hours) || 2),
    waitlistMatch: (el) => openWaitlist(el.dataset.date, el.dataset.time, state.guests, 3),
    closeWaitlist: () => closeModal('waitlist-modal'),
    submitWaitlist,
    submitBooking,
    copyLink: async () => {
        const input = $('booking-link');
        try { await navigator.clipboard.writeText(input.value); $('copy-link-btn').textContent = t('copied'); }
        catch { input.select(); }
    },
    addBooking: addBookingFromInput,
    cancelBooking: (el) => cancelBooking(el.dataset.id),
    forgetBooking: (el) => { forgetBookingId(el.dataset.id); renderMyBookings(); },
    openReview,
    closeReview,
    rate: (el) => setRating(Number(el.dataset.n)),
    submitReview,
    closeModalBg: (el, e) => { if (e.target === el) closeModal(el.id); },
    saveLang: (el) => { try { localStorage.setItem('tawelty_lang', el.dataset.lang); } catch { /* private mode */ } },
});

['f-day', 'f-time', 'f-guests'].forEach(id => $(id).addEventListener('change', finderChanged));
$('search-input').addEventListener('input', applyFilters);
$('search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { closeModal('search-modal'); toList(); } });
['filter-city', 'filter-cuisine', 'filter-price'].forEach(id => $(id).addEventListener('change', applyFilters));
$('date').addEventListener('change', () => pickDay($('date').value));
$('sizes').addEventListener('change', (e) => { if (e.target.id === 'size-more') pickSize(Number(e.target.value)); });
$('booking-code-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') addBookingFromInput(); });

fillCountrySelects(LANG);
setupViewer();
loadHome();
