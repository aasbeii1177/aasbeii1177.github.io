// Tawelty public site: restaurant list, profiles, booking, My Bookings.
// Used by both index.html (English) and index_ar.html (Arabic); the page's
// <html lang> decides which strings from i18n.js are shown.
import { db } from './fb-app.js';
import {
    collection, getDocs, getDoc, doc, query, where, onSnapshot,
    writeBatch, updateDoc, addDoc, serverTimestamp
} from './fb-firestore.js';
import { damascusDateStr, damascusMinutes } from './time.js';
import {
    esc, safeUrl, bgUrl, PLACEHOLDER_IMG, checkPhone, formatTime12, formatDate,
    bindActions, $, show
} from './utils.js';
import { fillCountrySelects } from './countries.js';
import {
    slotIdFor, slotDataFrom, venueSettings, computeTimeGrid, seatsByMatch, timeToIndex, indexToTime
} from './booking-core.js';
import { STRINGS, CITY_AR } from './i18n.js';

const LANG = document.documentElement.lang === 'ar' ? 'ar' : 'en';
const S = STRINGS[LANG];
// t('key', { n: 3 }) → text with {n} filled in
const t = (key, vars = {}) => String(S[key] ?? STRINGS.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');

const HERO_GRADIENT = 'linear-gradient(to bottom, rgba(0,0,0,0.25), rgba(26,23,20,0.80))';
const BOOKINGS_KEY = 'tawelty_bookings';
const BOOKING_ID_RE = /^[A-Za-z0-9]{20}$/;

const state = {
    restaurants: [],
    current: null,        // restaurant being booked
    settings: null,       // venueSettings(current)
    time: '',             // chosen start time "H:MM"
    hours: 0,             // chosen sitting length
    match: null,          // chosen fan-zone match
    fullPhone: '',
    profileId: null,
};

// ── RESTAURANT FIELDS IN THE PAGE'S LANGUAGE ──
const L = {
    name: (r) => (LANG === 'ar' ? r.nameAr || r.name : r.name) || '',
    cuisine: (r) => (LANG === 'ar' ? r.cuisineAr || r.cuisine : r.cuisine) || (r.venueType === 'fanzone' ? t('fanZone') : t('general')),
    location: (r) => (LANG === 'ar' ? r.locationAr || r.location : r.location) || '',
    city: (r) => { const c = r.city || 'Damascus'; return LANG === 'ar' ? (CITY_AR[c] || c) : c; },
    description: (r) => (LANG === 'ar' ? r.descriptionAr || r.description : r.description || r.descriptionAr) || '',
    button: (r) => (LANG === 'ar' ? r.btnTextAr || r.btnText : r.btnText) || (r.venueType === 'fanzone' ? t('bookSeat') : t('reserveTable')),
};
const hoursText = (s) => `${formatTime12(s.open, LANG)} – ${formatTime12(s.close, LANG)}`;
const coverImage = (r) => safeUrl(r.image, PLACEHOLDER_IMG);

// ==========================================
// NAVIGATION
// ==========================================
function setNav(activeId) {
    document.querySelectorAll('.nav-tab').forEach(el => {
        const on = el.id === activeId;
        el.classList.toggle('active', on);
        if (on) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
    });
}

function showSection(id) {
    ['home-page', 'booking-page', 'manage-page'].forEach(s => $(s).classList.toggle('active-section', s === id));
    // On the booking and My Bookings views the hero and trust bar are hidden, so
    // the form starts at the top of the screen.
    document.body.classList.toggle('form-view', id !== 'home-page');
    window.scrollTo(0, 0);
}

function goHome() {
    showSection('home-page');
    setNav('nav-home');
}

function openManage() {
    showSection('manage-page');
    setNav('nav-manage');
    renderMyBookings();
}

function openModal(id) { $(id).style.display = 'block'; document.body.classList.add('modal-open'); }
function closeModal(id) { $(id).style.display = 'none'; document.body.classList.remove('modal-open'); }

// ==========================================
// HOME: LIST, CHIPS, SEARCH
// ==========================================
async function loadHome() {
    $('date').setAttribute('min', damascusDateStr());
    watchHeroImage();

    try {
        const snap = await getDocs(collection(db, 'restaurants'));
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

        renderTrustCount();
        renderCuisineChips();
        fillFilterSelects();
        renderList(state.restaurants);
        openFromAddress();
    } catch (e) {
        console.error(e);
        $('restaurant-list-container').innerHTML = `<p class="list-empty">${esc(t('loadError'))}</p>`;
    } finally {
        show('loader-main', false);
    }
}

// The home photo comes from the admin page (app_settings/homepage). The site
// ships the same photo in img/, so first-time visitors don't see a stock photo.
function watchHeroImage() {
    const hero = document.querySelector('.hero-container');
    if (!hero) return;
    const apply = (url) => { hero.style.backgroundImage = `${HERO_GRADIENT}, ${bgUrl(url)}`; };
    const cached = localStorage.getItem('tawelty_hero_bg');
    if (cached && /^https:\/\//.test(cached)) apply(cached);
    onSnapshot(doc(db, 'app_settings', 'homepage'), (snap) => {
        const url = snap.exists() ? snap.data().backgroundImage : '';
        if (url && /^https:\/\//.test(url)) {
            apply(url);
            localStorage.setItem('tawelty_hero_bg', url);
        }
    }, () => { /* keep the shipped photo if Firestore can't be reached */ });
}

// Show the number of restaurants only once there are enough to impress.
function renderTrustCount() {
    const n = state.restaurants.length;
    const num = $('trust-count');
    const label = $('trust-count-label');
    if (n >= 5) { num.textContent = n + '+'; label.textContent = t('trustRestaurants'); }
    else { num.textContent = t('trustCurated'); label.textContent = t('trustCuratedSub'); }
}

// Cuisine chips are built from the restaurants that are actually listed.
function renderCuisineChips() {
    const box = $('hero-pills');
    const seen = new Map();
    state.restaurants.forEach(r => {
        if (r.venueType === 'fanzone') return;
        const label = L.cuisine(r);
        if (r.cuisine && !seen.has(r.cuisine)) seen.set(r.cuisine, label);
    });
    if (seen.size < 2) { box.innerHTML = ''; box.hidden = true; return; }
    box.hidden = false;
    box.innerHTML = [...seen].map(([value, label]) =>
        `<button type="button" class="hero-pill" data-action="filterCuisine" data-cuisine="${esc(value)}">${esc(label)}</button>`
    ).join('');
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

function heroSearch() {
    renderList(state.restaurants.filter(r => matchesText(r, $('hero-search-input').value)));
}

function applyFilters() {
    const text = $('search-input').value;
    const city = $('filter-city').value;
    const cuisine = $('filter-cuisine').value;
    const price = $('filter-price').value;
    renderList(state.restaurants.filter(r =>
        matchesText(r, text) &&
        (city === 'All' || r.city === city) &&
        (cuisine === 'All' || r.cuisine === cuisine) &&
        (price === 'All' || r.price === price)
    ));
}

function renderList(list) {
    const box = $('restaurant-list-container');
    if (!list.length) {
        box.innerHTML = `<p class="list-empty">${esc(t('noRestaurants'))}</p>`;
        return;
    }
    box.innerHTML = list.map(r => {
        const s = venueSettings(r);
        const desc = L.description(r);
        const short = desc.length > 100 ? desc.substring(0, 100) + '…' : desc;
        const venueLink = `?venue=${encodeURIComponent(r.name)}`;
        return `
        <article class="card" data-action="openProfile" data-id="${esc(r.id)}">
            <div class="card-img-wrapper">
                <div class="card-img" style="background-image:${bgUrl(r.image, PLACEHOLDER_IMG)}" role="img" aria-label="${esc(L.name(r))}"></div>
                <div class="card-badge">${esc(L.cuisine(r))}</div>
            </div>
            <div class="card-content">
                <div class="card-tags">
                    <span class="tag tag-cuisine">${esc(L.cuisine(r))}</span>
                    <span class="tag tag-price">${esc(r.price)}</span>
                </div>
                <h3 class="card-title"><a href="${venueLink}" data-action="openProfile" data-id="${esc(r.id)}">${esc(L.name(r))}</a></h3>
                <div class="card-details">
                    <span class="card-row">
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
                        ${esc(L.city(r))}${L.location(r) ? ' · ' + esc(L.location(r)) : ''}
                    </span>
                    <span class="card-row">
                        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                        <span dir="ltr">${esc(hoursText(s))}</span>
                    </span>
                    ${short ? `<span class="card-row card-desc">${esc(short)}</span>` : ''}
                </div>
                <button type="button" class="btn-card" data-action="book" data-id="${esc(r.id)}">
                    ${esc(L.button(r))}
                    <svg viewBox="0 0 24 24" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
                </button>
            </div>
        </article>`;
    }).join('');
}

// Addresses people can share:
//   ?restaurant=Askim  → opens the booking form (old links keep working)
//   ?venue=Askim       → opens the restaurant's profile
//   ?booking=<code>    → opens My Bookings with that booking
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
// RESTAURANT PROFILE
// ==========================================
async function openProfile(id, { push = true } = {}) {
    const r = state.restaurants.find(x => x.id === id);
    if (!r) return;
    state.profileId = id;
    const s = venueSettings(r);
    const overlay = $('profile-overlay');
    overlay.style.display = 'block';
    overlay.classList.add('open');
    overlay.scrollTop = 0;
    $('profile-reserve-bar').style.display = 'block';
    document.body.classList.add('profile-open');   // hides the bottom menu (it covered the Reserve button)
    document.body.style.overflow = 'hidden';

    if (push) history.pushState({ profile: id }, '', `?venue=${encodeURIComponent(r.name)}`);
    document.title = `${L.name(r)} · ${t('siteName')}`;

    // Photos: a gallery photo of the room makes a better cover than the logo.
    const photos = [...(r.gallery || []), r.image].map(u => safeUrl(u)).filter(Boolean);
    const unique = [...new Set(photos)];
    state.profilePhotos = unique;
    $('profile-hero-img').style.backgroundImage = bgUrl(unique[0], PLACEHOLDER_IMG);
    $('profile-name').textContent = L.name(r);
    $('profile-tags').innerHTML = `
        <span class="profile-tag">${esc(L.cuisine(r))}</span>
        <span class="profile-tag gold">${esc(r.price)}</span>
        <span class="profile-tag">${esc(L.city(r))}</span>`;

    const gallery = $('profile-gallery');
    if (unique.length > 1) {
        gallery.innerHTML = unique.map((img, i) =>
            `<button type="button" class="gallery-thumb ${i === 0 ? 'active' : ''}" style="background-image:${bgUrl(img)}" data-action="thumb" data-index="${i}" aria-label="${esc(t('photo'))} ${i + 1}"></button>`
        ).join('');
        gallery.style.display = 'flex';
    } else {
        gallery.innerHTML = '';
        gallery.style.display = 'none';
    }

    const mapUrl = safeUrl(r.mapUrl);
    const phone = String(r.phone || '').replace(/[^\d+]/g, '');
    const info = [
        [ICONS.pin, t('location'), `${esc(L.city(r))}${L.location(r) ? ' · ' + esc(L.location(r)) : ''}` +
            (mapUrl ? `<br><a class="profile-link" href="${mapUrl}" target="_blank" rel="noopener">${esc(t('openMap'))}</a>` : '')],
        [ICONS.clock, t('hours'), `<span dir="ltr">${esc(hoursText(s))}</span>`],
        [ICONS.price, t('priceRange'), esc(r.price)],
        [ICONS.food, t('cuisine'), esc(L.cuisine(r))],
    ];
    if (phone) info.push([ICONS.phone, t('phone'), `<a class="profile-link" href="tel:${esc(phone)}" dir="ltr">${esc(r.phone)}</a>`]);
    $('profile-info-grid').innerHTML = info.map(([icon, label, value]) => `
        <div class="profile-info-item">
            ${icon}
            <div>
                <div class="profile-info-label">${esc(label)}</div>
                <div class="profile-info-value">${value}</div>
            </div>
        </div>`).join('');

    const desc = L.description(r);
    show('profile-desc-section', !!desc, 'block');
    $('profile-description').textContent = desc;

    const menuImgs = (r.menuImages || []).map(u => safeUrl(u)).filter(Boolean);
    const menuLink = safeUrl(r.menuPdfUrl);
    state.menuPhotos = menuImgs;
    show('profile-menu-section', !!(menuImgs.length || menuLink), 'block');
    $('profile-menu-images').innerHTML =
        menuImgs.map((img, i) => `<img class="menu-img" src="${img}" alt="${esc(t('menu'))} ${i + 1}" data-action="menuImg" data-index="${i}" loading="lazy">`).join('') +
        (menuLink ? `<a href="${menuLink}" target="_blank" rel="noopener" class="menu-pdf-btn">📄 ${esc(t('viewMenu'))}</a>` : '');

    $('profile-reserve-btn').textContent = L.button(r);
    $('profile-reserve-btn').dataset.id = r.id;

    setStructuredData(r, s, phone);
    loadReviews(r);
}

function closeProfile({ fromHistory = false } = {}) {
    if (!fromHistory && history.state && history.state.profile) { history.back(); return; }
    const overlay = $('profile-overlay');
    overlay.style.display = 'none';
    overlay.classList.remove('open');
    $('profile-reserve-bar').style.display = 'none';
    document.body.classList.remove('profile-open');
    document.body.style.overflow = '';
    document.title = t('pageTitle');
    state.profileId = null;
    const ld = $('ld-restaurant');
    if (ld) ld.remove();
}

window.addEventListener('popstate', (e) => {
    if (e.state && e.state.profile) openProfile(e.state.profile, { push: false });
    else if (state.profileId) closeProfile({ fromHistory: true });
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
            <div class="reviews-score">${avg.toFixed(1)}</div>
            <div>
                <div class="reviews-stars" aria-label="${avg.toFixed(1)} / 5">${'⭐'.repeat(Math.round(avg))}</div>
                <div class="reviews-total">${esc(reviews.length === 1 ? t('oneReview') : t('nReviews', { n: reviews.length }))}</div>
                <div class="reviews-count">${esc(t('verifiedVisits'))}</div>
            </div>`;
        $('profile-reviews-list').innerHTML = reviews.map(rv => {
            const stars = Math.max(0, Math.min(5, Number(rv.rating) || 0));
            const when = rv.createdAt?.toDate ? formatDate(rv.createdAt.toDate().toISOString().slice(0, 10), LANG, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
            return `
            <div class="review-item">
                <div class="review-item-header">
                    <span class="review-item-name">${esc(rv.firstName || t('guest'))}</span>
                    <span class="review-item-date">${esc(when)}</span>
                </div>
                <div class="review-item-stars" aria-label="${stars} / 5">${'⭐'.repeat(stars)}</div>
                ${rv.text ? `<div class="review-item-text">"${esc(rv.text)}"</div>` : ''}
            </div>`;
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
// BOOKING FORM
// ==========================================
function openBooking(r) {
    if (state.profileId) closeProfile({ fromHistory: !(history.state && history.state.profile) });
    state.current = r;
    state.settings = venueSettings(r);
    state.time = '';
    state.hours = 0;
    state.match = null;

    $('selected-restaurant-title').textContent = L.name(r);
    $('date').value = '';
    $('persons').value = Math.min(2, state.settings.maxParty);
    $('persons').max = state.settings.maxParty;
    $('persons-hint').textContent = t('maxParty', { n: state.settings.maxParty });
    $('note').value = '';
    $('date').disabled = false;
    $('policy-check').checked = false;
    $('btn-confirm-final').disabled = true;
    switchStep('step1');

    if (state.settings.venueType === 'fanzone') {
        show('date-persons-row', false);
        gridMessage(t('loadingMatches'));
        loadMatchCards();
    } else {
        show('date-persons-row', true, 'flex');
        gridMessage(t('pickDateFirst'));
    }
    showSection('booking-page');
    setNav('');
}

function switchStep(id) {
    ['step1', 'step2', 'step3'].forEach(s => show(s, s === id, 'block'));
    window.scrollTo(0, 0);
}

function gridMessage(text, cls = '') {
    $('time-grid').innerHTML = `<div class="grid-msg ${cls}">${text}</div>`;
}

async function readSlots(filters) {
    const snap = await getDocs(query(collection(db, 'slots'), ...filters.map(([f, v]) => where(f, '==', v))));
    const out = [];
    snap.forEach(d => out.push(d.data()));
    return out;
}

async function loadMatchCards() {
    const r = state.current;
    try {
        const snap = await getDocs(collection(db, 'restaurants', r.id, 'matches'));
        if (snap.empty) return gridMessage(esc(t('noMatches')));
        const matches = [];
        snap.forEach(d => matches.push({ id: d.id, ...d.data() }));
        matches.sort((a, b) => a.date === b.date ? String(a.time).localeCompare(String(b.time)) : String(a.date).localeCompare(String(b.date)));

        const taken = seatsByMatch(await readSlots([['restaurant', r.name]]));
        const today = damascusDateStr();
        const now = damascusMinutes();
        const html = matches.filter(m => {
            if (m.date < today) return false;
            if (m.date === today) {
                const [h, min] = String(m.time).split(':').map(Number);
                if (h * 60 + (min || 0) <= now) return false;
            }
            return true;
        }).map(m => {
            const booked = taken[m.id] || 0;
            const capacity = Number(m.capacity) || 0;
            const left = capacity - booked;
            const title = `${m.emoji || ''} ${m.team1 || ''}${m.team2 ? ` ${t('vs')} ${m.team2}` : ''}`.trim();
            let spots, cls = 'match-card', action = '';
            if (left <= 0) {
                spots = `<button type="button" class="match-spots waitlist" data-action="waitlistMatch" data-date="${esc(m.date)}" data-time="${esc(m.time)}">⏳ ${esc(t('joinWaitlist'))}</button>`;
                cls += ' full';
            } else {
                spots = left / (capacity || 1) <= 0.2
                    ? `<span class="match-spots low">⚠️ ${esc(t('onlyLeft', { n: left }))}</span>`
                    : `<span class="match-spots available">✅ ${esc(t('available'))}</span>`;
                action = `data-action="selectMatch" data-id="${esc(m.id)}" role="button" tabindex="0"`;
            }
            return `
            <div class="${cls}" ${action} data-title="${esc(title)}" data-date="${esc(m.date)}" data-time="${esc(m.time)}" data-left="${left}">
                <div>
                    <div class="match-teams">${esc(title)}</div>
                    <div class="match-meta">
                        <span>📅 ${esc(formatDate(m.date, LANG))}</span>
                        <span dir="ltr">⏰ ${esc(formatTime12(m.time, LANG))}</span>
                    </div>
                </div>
                ${spots}
            </div>`;
        }).join('');
        $('time-grid').innerHTML = html || `<div class="grid-msg">${esc(t('noUpcomingMatches'))}</div>`;
    } catch (e) {
        console.error(e);
        gridMessage(esc(t('networkError')), 'error');
    }
}

function selectMatch(el) {
    document.querySelectorAll('.match-card').forEach(c => c.classList.remove('selected'));
    el.classList.add('selected');
    state.match = { id: el.dataset.id, name: el.dataset.title };
    state.time = el.dataset.time;
    state.hours = 3;
    $('date').value = el.dataset.date;
    const left = parseInt(el.dataset.left, 10) || 1;
    const max = Math.min(left, state.settings.maxParty);
    $('persons').max = max;
    if (parseInt($('persons').value, 10) > max) $('persons').value = 1;
    // Fan zones pick the number of seats after the match.
    show('date-persons-row', true, 'flex');
    $('date').disabled = true;
}

async function updateTimeSlots() {
    if (state.settings.venueType === 'fanzone') return;
    state.time = '';
    const date = $('date').value;
    const guests = Math.max(1, parseInt($('persons').value, 10) || 2);
    const r = state.current;

    if (guests > state.settings.maxParty) {
        $('persons').value = state.settings.maxParty;
        return gridMessage(esc(t('partyTooBig', { n: state.settings.maxParty })), 'error');
    }
    if (!date) return gridMessage(esc(t('pickDate')));
    const today = damascusDateStr();
    if (date < today) return gridMessage(`⚠️ ${esc(t('pastDate'))}`, 'error');
    if ((r.closedDates || []).includes(date)) {
        return gridMessage(`🚫 ${esc(t('dayPaused'))}<br><span class="grid-msg-sub">${esc(t('pickAnotherDay'))}</span>`, 'error');
    }
    gridMessage(esc(t('checking')));

    try {
        // Re-read the restaurant so blocks a manager added a minute ago count.
        const fresh = await getDoc(doc(db, 'restaurants', r.id));
        const latest = fresh.exists() ? fresh.data() : r;
        if ((latest.closedDates || []).includes(date)) {
            return gridMessage(`🚫 ${esc(t('dayPaused'))}<br><span class="grid-msg-sub">${esc(t('pickAnotherDay'))}</span>`, 'error');
        }
        const blocked = (latest.blockedSlots && latest.blockedSlots[date]) || [];
        const holds = await readSlots([['restaurant', r.name], ['date', date]]);
        const grid = computeTimeGrid({
            settings: state.settings, groupSize: guests, holds, blocked,
            isToday: date === today, nowMinutes: damascusMinutes(),
        });
        if ($('date').value !== date) return; // the guest changed the date meanwhile

        if (!grid.some(g => g.state !== 'past')) return gridMessage(esc(t('noTimesLeft')));
        let html = '', anyFull = false, anyBlocked = false;
        grid.forEach(g => {
            const label = esc(formatTime12(g.time, LANG));
            if (g.state === 'past') {
                html += `<div class="time-slot disabled" aria-disabled="true">${label}</div>`;
            } else if (g.state === 'blocked') {
                anyBlocked = true;
                html += `<div class="time-slot disabled" title="${esc(t('reservedCall'))}" aria-disabled="true">—</div>`;
            } else if (g.state === 'full') {
                anyFull = true;
                html += `<button type="button" class="time-slot slot-full" data-action="waitlistSlot" data-time="${g.time}" data-hours="${g.hours}" title="${esc(t('joinWaitlist'))}">${label}<br>⏳</button>`;
            } else {
                html += `<button type="button" class="time-slot ${g.state === 'short' ? 'warning' : ''}" data-action="selectSlot" data-time="${g.time}" data-hours="${g.hours}">${label}</button>`;
            }
        });
        $('time-grid').innerHTML = html;
        if (grid.some(g => g.state === 'short')) appendGridNote('grid-hint', esc(t('shortHint')));
        if (anyFull) appendGridNote('grid-hint', t('waitlistHint'));
        if (anyBlocked) appendGridNote('grid-notice', esc(t('someReserved')));
    } catch (e) {
        console.error(e);
        gridMessage(`⚠️ ${esc(t('networkError'))}`, 'error');
    }
}

function appendGridNote(cls, html) {
    const el = document.createElement('div');
    el.className = cls;
    el.innerHTML = html;
    $('time-grid').appendChild(el);
}

function selectSlot(el) {
    document.querySelectorAll('.time-slot').forEach(d => d.classList.remove('selected'));
    el.classList.add('selected');
    state.time = el.dataset.time;
    state.hours = Number(el.dataset.hours) || state.settings.duration;
}

const endTime = (start, hours) => indexToTime(Math.min(48, timeToIndex(start) + Math.round(hours * 2)));
const hoursLabel = (h) => (h === 1 ? t('oneHour') : t('nHours', { n: h }));

function goToReview() {
    const name = $('name').value.trim();
    if (!name) return alert(t('enterName'));
    const phone = checkPhone($('phone-code').value, $('phone').value);
    if (!phone.ok) return alert(t(phone.reason === 'syria' ? 'badSyrianPhone' : 'badPhone'));
    if (!$('date').value) return alert(t('pickDate'));
    if (!state.time) return alert(t(state.settings.venueType === 'fanzone' ? 'pickMatch' : 'pickTime'));
    const guests = parseInt($('persons').value, 10) || 0;
    const max = Math.min(state.settings.maxParty, parseInt($('persons').max, 10) || state.settings.maxParty);
    if (guests < 1 || guests > max) return alert(t('partyTooBig', { n: max }));

    state.fullPhone = phone.full;
    $('rev-loc').textContent = L.name(state.current) + (state.match ? ` · ${state.match.name}` : '');
    $('rev-name').textContent = name;
    $('rev-phone-display').textContent = '+' + phone.full;
    $('rev-time-display').textContent = `${formatDate($('date').value, LANG, { weekday: 'long', day: 'numeric', month: 'long' })}, ` +
        `${formatTime12(state.time, LANG)} – ${formatTime12(endTime(state.time, state.hours), LANG)}`;
    $('rev-guests').textContent = guests;
    $('rev-duration').textContent = hoursLabel(state.hours);
    const note = $('note').value.trim();
    show('rev-note-row', !!note, 'block');
    $('rev-note').textContent = note;
    switchStep('step2');
}

async function submitBooking() {
    const btn = $('btn-confirm-final');
    btn.disabled = true;
    const r = state.current;
    const resRef = doc(collection(db, 'reservations'));   // id made here, used as the private booking code
    const booking = {
        restaurant: r.name,
        name: $('name').value.trim().slice(0, 80),
        phone: state.fullPhone,
        date: $('date').value,
        time: state.time,
        persons: parseInt($('persons').value, 10),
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
    try {
        const slotId = await slotIdFor(resRef.id);
        booking.slotId = slotId;
        const batch = writeBatch(db);
        batch.set(doc(db, 'slots', slotId), { ...slotDataFrom(booking), createdAt: serverTimestamp() });
        batch.set(resRef, booking);
        await batch.commit();

        saveBookingId(resRef.id);
        const link = bookingLink(resRef.id);
        $('booking-link').value = link;
        $('booking-code').textContent = resRef.id;
        switchStep('step3');
    } catch (e) {
        console.error(e);
        alert(t('bookingFailed'));
        btn.disabled = !$('policy-check').checked;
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
    if (!m) return alert(t('badBookingCode'));
    saveBookingId(m[1]);
    $('booking-code-input').value = '';
    renderMyBookings();
}

async function renderMyBookings() {
    const list = $('user-bookings-list');
    const ids = savedBookingIds();
    if (!ids.length) {
        list.innerHTML = `<p class="list-empty small">${esc(t('noSavedBookings'))}</p>`;
        return;
    }
    list.innerHTML = `<div class="list-empty small">${esc(t('loadingBookings'))}</div>`;
    const today = damascusDateStr();
    const cards = await Promise.all(ids.map(async (id) => {
        try {
            const snap = await getDoc(doc(db, 'reservations', id));
            if (!snap.exists()) { forgetBookingId(id); return ''; }
            const d = snap.data();
            const r = state.restaurants.find(x => x.name === d.restaurant);
            const title = r ? L.name(r) : d.restaurant;
            const cancelled = d.archived || d.status === 'Declined' || d.status === 'Cancelled';
            const past = d.date < today;
            let status, color;
            if (d.archived) { status = t('statusCancelled'); color = '#7F8C8D'; }
            else if (d.status === 'Declined') { status = t('statusDeclined'); color = '#C0392B'; }
            else if (d.status === 'Accepted' || d.status === 'Seated' || d.status === 'Finished') { status = t('statusConfirmed'); color = '#27AE60'; }
            else if (d.status === 'No-Show') { status = t('statusNoShow'); color = '#C0392B'; }
            else { status = t('statusPending'); color = '#E67E22'; }

            let action = '';
            if (!cancelled && !past && (d.status === 'Pending' || d.status === 'Accepted')) {
                action = `<button type="button" class="btn-cancel-user" data-action="cancelBooking" data-id="${id}">${esc(t('cancelBooking'))}</button>`;
            } else if (!cancelled && past && ['Accepted', 'Seated', 'Finished'].includes(d.status)) {
                action = d.isReviewed
                    ? `<p class="my-rating">⭐ ${esc(t('yourRating', { n: d.rating }))}</p>`
                    : `<button type="button" class="btn-review" data-action="openReview" data-id="${id}" data-title="${esc(title)}">⭐ ${esc(t('leaveReview'))}</button>`;
            }
            return `
            <div class="my-booking-card">
                <h3>${esc(title)}</h3>
                ${d.matchName ? `<p>🏟 ${esc(d.matchName)}</p>` : ''}
                <p>📅 ${esc(formatDate(d.date, LANG, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }))} · <span dir="ltr">${esc(formatTime12(d.time, LANG))}</span></p>
                <p>👤 ${esc(t('nGuests', { n: d.persons }))}</p>
                <p>${esc(t('status'))}: <strong style="color:${color}">${esc(status)}</strong></p>
                ${action}
                <button type="button" class="btn-link-small" data-action="forgetBooking" data-id="${id}">${esc(t('removeFromDevice'))}</button>
            </div>`;
        } catch (e) {
            // No connection (or a Firestore hiccup): keep the code. It is the guest's
            // only way back to this booking. Only a missing booking is dropped (above).
            console.warn(e);
            return `<div class="my-booking-card"><p>${esc(t('networkError'))}</p></div>`;
        }
    }));
    const html = cards.join('');
    list.innerHTML = html || `<p class="list-empty small">${esc(t('noSavedBookings'))}</p>`;
}

async function cancelBooking(id) {
    if (!confirm(t('confirmCancel'))) return;
    try {
        await updateDoc(doc(db, 'reservations', id), { archived: true, cancelledBy: 'guest', cancelledAt: serverTimestamp() });
        alert(t('cancelled'));
    } catch (e) {
        console.error(e);
        alert(t('cancelFailed'));
    }
    renderMyBookings();
}

function openReview(el) {
    $('review-booking-id').value = el.dataset.id;
    $('review-res-name').textContent = el.dataset.title;
    openModal('review-modal');
}

function closeReview() {
    closeModal('review-modal');
    $('review-text').value = '';
    $('review-rating').value = '5';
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
        alert(t('thanksReview'));
        closeReview();
        renderMyBookings();
    } catch (e) {
        console.error(e);
        alert(t('reviewFailed'));
    }
}

// ==========================================
// WAITLIST
// ==========================================
function openWaitlist(date, time, persons, hours) {
    const r = state.current;
    state.waitlist = { date, time, persons, hours };
    $('wl-slot-display').textContent = t('waitlistSlot', {
        place: L.name(r), date: formatDate(date, LANG), time: formatTime12(time, LANG), n: persons,
    });
    $('wl-name').value = $('name').value || '';
    $('wl-phone').value = $('phone').value || '';
    $('wl-code').value = $('phone-code').value;
    show('wl-success', false);
    const btn = $('wl-submit-btn');
    btn.style.display = 'block';
    btn.disabled = false;
    btn.textContent = t('addToWaitlist');
    openModal('waitlist-modal');
}

async function submitWaitlist() {
    const name = $('wl-name').value.trim();
    if (!name) return alert(t('enterName'));
    const phone = checkPhone($('wl-code').value, $('wl-phone').value);
    if (!phone.ok) return alert(t(phone.reason === 'syria' ? 'badSyrianPhone' : 'badPhone'));
    const btn = $('wl-submit-btn');
    btn.textContent = t('adding');
    btn.disabled = true;
    const w = state.waitlist;
    try {
        await addDoc(collection(db, 'waitlist'), {
            restaurant: state.current.name,
            name: name.slice(0, 80),
            phone: phone.full,
            date: w.date,
            time: w.time,
            persons: w.persons,
            duration: w.hours,
            contacted: false,
            lang: LANG,
            createdAt: serverTimestamp(),
        });
        btn.style.display = 'none';
        show('wl-success', true, 'block');
    } catch (e) {
        console.error(e);
        alert(t('waitlistFailed'));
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
    show('join-success', false);
    const btn = $('join-submit-btn');
    btn.style.display = 'block';
    btn.textContent = t('sendRequest');
    btn.disabled = false;
    openModal('join-modal');
}

async function submitJoinRequest() {
    const v = (id) => $(id).value.trim();
    const name = v('join-name'), nameAr = v('join-name-ar');
    if (!name && !nameAr) return alert(t('enterBusiness'));
    if (!v('join-location')) return alert(t('enterArea'));
    if (!v('join-owner')) return alert(t('enterOwner'));
    const phone = checkPhone($('join-code').value, v('join-phone'));
    if (!phone.ok) return alert(t(phone.reason === 'syria' ? 'badSyrianPhone' : 'badPhone'));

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
        btn.style.display = 'none';
        show('join-success', true, 'block');
    } catch (e) {
        console.error(e);
        alert(t('requestFailed'));
        btn.textContent = t('sendRequest');
        btn.disabled = false;
    }
}

// ==========================================
// ICONS
// ==========================================
const svg = (inner) => `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
const ICONS = {
    pin: svg('<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>'),
    clock: svg('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
    price: svg('<line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>'),
    food: svg('<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'),
    phone: svg('<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>'),
};

// ==========================================
// WIRING
// ==========================================
const byId = (el) => state.restaurants.find(r => r.id === el.dataset.id);

bindActions({
    goHome: () => { if (state.profileId) closeProfile(); goHome(); },
    openManage: () => { if (state.profileId) closeProfile(); openManage(); },
    openSearch: () => { openModal('search-modal'); setNav('nav-search'); },
    closeSearch: () => { closeModal('search-modal'); goHome(); },
    openJoinUs,
    closeJoinUs: () => closeModal('join-modal'),
    submitJoinRequest,
    heroSearch: () => { heroSearch(); document.querySelector('.container').scrollIntoView({ behavior: 'smooth' }); },
    filterCuisine: (el) => {
        const already = el.classList.contains('active');
        document.querySelectorAll('.hero-pill').forEach(p => p.classList.remove('active'));
        if (already) { renderList(state.restaurants); return; }
        el.classList.add('active');
        renderList(state.restaurants.filter(r => r.cuisine === el.dataset.cuisine));
        goHome();
    },
    openProfile: (el, e) => { e.preventDefault(); openProfile(el.dataset.id); },
    closeProfile: () => closeProfile(),
    book: (el) => { const r = byId(el); if (r) openBooking(r); },
    thumb: (el) => {
        const i = Number(el.dataset.index);
        $('profile-hero-img').style.backgroundImage = bgUrl(state.profilePhotos[i]);
        document.querySelectorAll('.gallery-thumb').forEach(tb => tb.classList.toggle('active', tb === el));
        openImgViewer(state.profilePhotos, i);
    },
    heroPhoto: () => { if (state.profilePhotos?.length) openImgViewer(state.profilePhotos, 0); },
    menuImg: (el) => openImgViewer(state.menuPhotos, Number(el.dataset.index)),
    closeImgViewer,
    viewerPrev: () => viewerNav(-1),
    viewerNext: () => viewerNav(1),
    selectSlot,
    selectMatch,
    waitlistSlot: (el) => openWaitlist($('date').value, el.dataset.time, parseInt($('persons').value, 10) || 2, Number(el.dataset.hours) || 2),
    waitlistMatch: (el) => openWaitlist(el.dataset.date, el.dataset.time, 1, 3),
    closeWaitlist: () => closeModal('waitlist-modal'),
    submitWaitlist,
    goToReview,
    backToStep1: () => switchStep('step1'),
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
    submitReview,
    closeModalBg: (el, e) => { if (e.target === el) closeModal(el.id); },
    saveLang: (el) => { try { localStorage.setItem('tawelty_lang', el.dataset.lang); } catch { /* private mode */ } },
});

// Inputs that react as you type or change them.
$('hero-search-input').addEventListener('input', heroSearch);
$('hero-search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { heroSearch(); document.querySelector('.container').scrollIntoView({ behavior: 'smooth' }); } });
$('search-input').addEventListener('input', applyFilters);
['filter-city', 'filter-cuisine', 'filter-price'].forEach(id => $(id).addEventListener('change', applyFilters));
$('date').addEventListener('change', updateTimeSlots);
$('persons').addEventListener('change', updateTimeSlots);
$('policy-check').addEventListener('change', () => { $('btn-confirm-final').disabled = !$('policy-check').checked; });
$('booking-code-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') addBookingFromInput(); });
document.addEventListener('keydown', (e) => {
    // role="button" match cards respond to Enter and Space like buttons.
    const el = e.target.closest && e.target.closest('[role="button"][data-action]');
    if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); el.click(); }
});

fillCountrySelects(LANG);
setupViewer();
loadHome();
