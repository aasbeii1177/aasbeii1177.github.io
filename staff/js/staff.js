// Tawelty staff portal (staff/index.html and staff/index_ar.html).
import { app, db, ADMIN_EMAIL } from '../../js/fb-app.js';
import { getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged } from '../../js/fb-auth.js';
import {
    collection, doc, getDoc, updateDoc, addDoc, query, where, onSnapshot, getDocs, deleteDoc, serverTimestamp
} from '../../js/fb-firestore.js';
import { getStorage, ref, uploadBytes, getDownloadURL } from '../../js/fb-storage.js';
import { damascusNow, damascusDateStr, damascusHour, damascusMinute, damascusSecond, addDays } from '../../js/time.js';
import { esc, safeUrl, bgUrl, waLink, formatDate, bindActions, $ } from '../../js/utils.js';
import { syncBookings, clearOrphanSlots } from '../../js/sync.js';
import { STAFF_STRINGS } from './i18n.js';

const LANG = document.documentElement.lang === 'ar' ? 'ar' : 'en';
const S = STAFF_STRINGS[LANG];
const t = (key, vars = {}) => String(S[key] ?? STAFF_STRINGS.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');

const auth = getAuth(app);
const storage = getStorage(app);
const AUDIO_SRC = 'https://assets.mixkit.co/active_storage/sfx/2869/2869-preview.m4a';

const st = {
    restaurant: '',       // restaurant name (bookings are linked by name)
    restaurantAr: '',
    resId: null,          // restaurants/{id}
    res: null,            // restaurant document
    maxGuests: 0, maxTables: 0, openTime: 12, closeTime: 22, vipThreshold: 3,
    bookings: [],         // [{ id, ...data }] from the live listener
    view: 'active',
    unsubscribe: null,
    explicitLogin: false,
    blockType: 'full',
    blockSlots: new Set(),
    gallery: [], menuImages: [],
    lastSweep: 0,
};

// ── AUTH ──
function login() {
    const raw = $('email').value.trim().toLowerCase().replace(/\s+/g, '_');
    const pass = $('password').value;
    const sound = $('notif-sound');
    if (sound) { sound.play().catch(() => {}); sound.pause(); }
    const email = raw.includes('@') ? raw : `${raw}@tawelty.com`;
    st.explicitLogin = true;
    signInWithEmailAndPassword(auth, email, pass).catch(() => {
        st.explicitLogin = false;
        showLoginMsg(t('loginFailed'));
    });
}

function showLoginMsg(text) {
    const msg = $('login-msg');
    msg.textContent = text;
    msg.classList.remove('hidden');
}

function logout() {
    if (st.unsubscribe) st.unsubscribe();
    signOut(auth).then(() => window.location.reload());
}

function showLogin() {
    $('login-view').classList.remove('hidden');
    $('dashboard-view').classList.add('hidden');
}

onAuthStateChanged(auth, async (user) => {
    if (!user) return showLogin();
    try {
        const managerSnap = await getDoc(doc(db, 'managers', user.email));
        if (!managerSnap.exists()) {
            if (user.email === ADMIN_EMAIL) {
                if (st.explicitLogin) { window.location.href = '../admin.html'; return; }
                await signOut(auth);
                return showLogin();
            }
            await signOut(auth);
            showLogin();
            return showLoginMsg(t('noAccess'));
        }

        $('login-view').classList.add('hidden');
        $('dashboard-view').classList.remove('hidden');
        st.restaurant = managerSnap.data().restaurant;
        $('manager-title').textContent = st.restaurant;

        await loadResDoc();
        if (st.res) {
            const d = st.res;
            st.restaurantAr = d.nameAr || st.restaurant;
            if (LANG === 'ar') $('manager-title').textContent = st.restaurantAr;
            st.maxGuests = d.capacity || 20;
            st.maxTables = d.tables || 10;
            st.openTime = d.openTime || 12;
            st.closeTime = d.closeTime || 22;
            st.vipThreshold = d.vipThreshold || 3;
            $('max-guests').textContent = `/ ${st.maxGuests} ${t('cap')}`;
            $('max-tables').textContent = `/ ${st.maxTables} ${t('tables')}`;
            if ((d.closedDates || []).includes(damascusDateStr())) setPauseButton(true);
        }
        startRealtimeListener();
    } catch (e) {
        console.error(e);
        signOut(auth);
    }
});

async function loadResDoc() {
    if (!st.restaurant) return;
    const snap = await getDocs(query(collection(db, 'restaurants'), where('name', '==', st.restaurant)));
    if (!snap.empty) {
        st.resId = snap.docs[0].id;
        st.res = snap.docs[0].data();
    }
}

// ── REALTIME BOOKINGS ──
function startRealtimeListener() {
    if (!st.restaurant) return;
    const sound = $('notif-sound');
    let firstLoad = true;
    st.unsubscribe = onSnapshot(query(collection(db, 'reservations'), where('restaurant', '==', st.restaurant)), (snapshot) => {
        st.bookings = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        recalculateDashboard();
        renderBookings();

        if (!firstLoad) {
            snapshot.docChanges().forEach((change) => {
                if (change.type !== 'added') return;
                const d = change.doc.data();
                if (!d.archived && d.source !== 'Manager' && d.status === 'Pending') {
                    sound.currentTime = 0;
                    sound.play().catch(() => {});
                    if ('vibrate' in navigator) navigator.vibrate([200, 100, 200]);
                }
            });
        }
        firstLoad = false;
        runSync();
    });
}

// Keeps the public availability (slots) and reviews in step with the bookings.
let syncing = false, syncAgain = false;
async function runSync() {
    if (syncing) { syncAgain = true; return; }
    syncing = true;
    try {
        const bookings = st.bookings.map(({ id, ...data }) => ({ id, data }));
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

// Visit history for the badges, worked out from this restaurant's own bookings.
function historyFor(phone) {
    const out = { cancels: 0, noShows: 0, successes: 0 };
    if (!phone || phone === 'N/A') return out;
    const cutoff = addDays(damascusDateStr(), -90);
    st.bookings.forEach(b => {
        if (b.phone !== phone) return;
        if (['Accepted', 'Seated', 'Finished'].includes(b.status)) out.successes++;
        if (b.date && b.date >= cutoff) {
            if (b.status === 'No-Show') out.noShows++;
            else if (b.archived === true || b.status === 'Declined') out.cancels++;
        }
    });
    return out;
}

function setPauseButton(paused) {
    const btn = $('btn-pause-today');
    btn.textContent = paused ? t('reopenToday') : t('pause');
    btn.classList.toggle('paused', paused);
}

async function togglePauseToday() {
    if (!st.resId) return;
    const btn = $('btn-pause-today');
    const original = btn.textContent;
    btn.textContent = t('wait');
    try {
        const fresh = await getDoc(doc(db, 'restaurants', st.resId));
        const today = damascusDateStr();
        let closedDates = (fresh.data().closedDates || []);
        if (closedDates.includes(today)) {
            closedDates = closedDates.filter(d => d !== today);
            await updateDoc(doc(db, 'restaurants', st.resId), { closedDates });
            setPauseButton(false);
            alert(t('reopened'));
        } else if (confirm(t('confirmPause'))) {
            closedDates = [...closedDates, today];
            await updateDoc(doc(db, 'restaurants', st.resId), { closedDates });
            setPauseButton(true);
            alert(t('paused'));
        } else {
            btn.textContent = original;
        }
        if (st.res) st.res.closedDates = closedDates;
    } catch (e) {
        console.error(e);
        alert(t('statusError'));
        btn.textContent = original;
    }
}

function recalculateDashboard() {
    const h = damascusHour();
    const m = String(damascusMinute()).padStart(2, '0');
    const s = String(damascusSecond()).padStart(2, '0');
    $('current-hour-display').textContent = `${h}:${m}:${s}`;
    if (!st.bookings) return;

    let liveGuests = 0, liveTables = 0;
    const today = damascusDateStr();
    const nowMinutes = h * 60 + damascusMinute();
    st.bookings.forEach(b => {
        if (b.date !== today || b.archived) return;
        const persons = parseInt(b.persons, 10) || 0;
        if (b.status === 'Seated') {
            liveGuests += persons; liveTables += Math.ceil(persons / 4);
        } else if (b.status === 'Accepted') {
            const [sh, sm] = String(b.time).split(':').map(Number);
            const start = sh * 60 + (sm || 0);
            const end = start + (Number(b.duration) || 3) * 60;
            if (nowMinutes >= start && nowMinutes < end) { liveGuests += persons; liveTables += Math.ceil(persons / 4); }
        }
    });
    const gEl = $('live-guests');
    gEl.textContent = liveGuests;
    $('live-tables').textContent = liveTables;
    gEl.style.color = liveGuests >= st.maxGuests ? 'var(--red)' : liveGuests >= st.maxGuests * 0.8 ? 'var(--orange)' : 'var(--text-main)';
}

// Private link the guest uses to see, cancel or review their booking.
function bookingLink(b) {
    const page = b.lang === 'ar' ? '../index_ar.html' : '../';
    const url = new URL(page, location.href);
    url.search = `?booking=${b.id}`;
    return url.href;
}

function renderBookings() {
    const list = $('bookings-list');
    const today = damascusDateStr();
    const items = st.bookings.filter(d => {
        if (st.view === 'active') {
            return d.status === 'Seated' || (!d.archived && (d.status === 'Pending' || d.status === 'Accepted') && d.date >= today);
        }
        if (st.view === 'past') {
            return !d.archived && d.status !== 'Declined' && d.status !== 'Seated' && (d.status === 'Finished' || d.status === 'No-Show' || d.date < today);
        }
        if (st.view === 'history') return d.archived || d.status === 'Declined';
        return false;
    });

    if (!items.length) {
        const viewName = { active: t('viewActive'), past: t('viewPast'), history: t('viewHistory') }[st.view] || '';
        list.innerHTML = `<div class="empty-state"><div class="icon">📋</div>${esc(t('noBookings', { view: viewName }))}</div>`;
        return;
    }

    items.sort((a, b) => {
        if (a.date !== b.date) return st.view === 'active' ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date);
        return toMinutes(a.time) - toMinutes(b.time);
    });

    let html = '', lastDate = null;
    for (const b of items) {
        if (b.date !== lastDate) {
            html += `<div class="date-header">${esc(formatDate(b.date, LANG, { weekday: 'short', day: 'numeric', month: 'short' }))}</div>`;
            lastDate = b.date;
        }
        const history = historyFor(b.phone);
        let badges = `<div class='badges-row'>`;
        if (history.successes >= st.vipThreshold) badges += `<div class="vip-badge">${esc(t('vip', { n: history.successes }))}</div>`;
        if (history.noShows >= 2) badges += `<div class="red-flag">${esc(t('noShows', { n: history.noShows }))}</div>`;
        else if (history.cancels >= 3) badges += `<div class="yellow-flag">${esc(t('cancels', { n: history.cancels }))}</div>`;
        badges += '</div>';

        const id = esc(b.id);
        let buttons = '';
        if (st.view === 'active' || st.view === 'past') {
            if (b.status === 'Pending') {
                buttons = `<div class="btn-decision-row">
                    <button type="button" class="btn-decision btn-accept" data-action="status" data-id="${id}" data-status="Accepted">${esc(t('accept'))}</button>
                    <button type="button" class="btn-decision btn-decline" data-action="status" data-id="${id}" data-status="Declined">${esc(t('decline'))}</button>
                </div>`;
            } else if (b.status === 'Accepted' && st.view === 'active') {
                const checkin = st.res && st.res.venueType === 'fanzone' ? t('checkedIn') : t('seated');
                buttons = `<div class="btn-decision-row">
                    <button type="button" class="btn-decision btn-seated" data-action="status" data-id="${id}" data-status="Seated">${esc(checkin)}</button>
                    <button type="button" class="btn-decision btn-noshow" data-action="status" data-id="${id}" data-status="No-Show">${esc(t('noShow'))}</button>
                </div>`;
            } else if (b.status === 'Seated') {
                buttons = `<div class="btn-decision-row">
                    <button type="button" class="btn-decision btn-finish" data-action="status" data-id="${id}" data-status="Finished">${esc(t('finish'))}</button>
                </div>`;
            } else if (b.status === 'Finished') {
                buttons = `<div class="status-label" style="color:var(--text-muted);">${esc(t('completed'))}</div>`;
            } else if (b.status === 'No-Show') {
                buttons = `<div class="status-label" style="color:var(--red);">${esc(t('noShowLabel'))}</div>`;
            } else {
                buttons = `<div class="status-label" style="color:var(--green);">${esc(t('accepted'))}</div>`;
            }
            buttons += `<div class="actions">
                <button type="button" class="btn-icon" data-action="openModal" data-mode="edit" data-id="${id}" aria-label="${esc(t('edit'))}">✏️</button>
                <button type="button" class="btn-icon delete" data-action="archive" data-id="${id}" style="color:var(--red);" aria-label="${esc(t('archive'))}">🗑</button>
            </div>`;
        } else {
            const label = b.cancelledBy === 'guest' ? t('cancelledByGuest') : b.status;
            buttons = `<div class="status-label" style="color:var(--text-hint);">❌ ${esc(label)}</div>`;
        }

        let review = '';
        if (b.isReviewed) {
            const stars = Math.max(0, Math.min(5, Number(b.rating) || 0));
            review = `<div class="review-box">
                <p>${esc(t('customerReview'))}</p>
                <div class="stars">${'⭐'.repeat(stars)}</div>
                ${b.reviewText ? `<div class="comment">"${esc(b.reviewText)}"</div>` : ''}
            </div>`;
        }

        const hasPhone = b.phone && b.phone !== 'N/A';
        const askReview = b.date < today && ['Accepted', 'Seated', 'Finished'].includes(b.status) && !b.isReviewed && hasPhone
            ? `<button type="button" class="btn-ask-review" data-action="askForReview" data-id="${id}">${esc(t('askReview'))}</button>` : '';
        const reminder = b.status === 'Accepted' && b.date >= today && hasPhone
            ? `<button type="button" class="btn-ask-review" style="background:rgba(52,152,219,0.08); color:#2980b9; border-color:rgba(52,152,219,0.25);" data-action="sendReminder" data-id="${id}">${esc(t('sendReminder'))}</button>` : '';

        html += `
        <div class="booking-card status-${esc(b.status)}">
            <div class="card-header" style="display:flex; justify-content:space-between; align-items:flex-start;">
                <h3 class="card-title">${esc(b.name)}</h3>
            </div>
            <div class="card-meta">
                ${b.matchName ? `<span style="color:var(--gold-dark); font-weight:700;">${esc(b.matchName)}</span>` : ''}
                <span dir="ltr">🕒 ${esc(b.time)}</span>
                <span>👤 ${esc(t('guestsN', { n: b.persons }))}</span>
                <span dir="ltr">📞 ${esc(b.phone)}</span>
            </div>
            ${b.note ? `<div class="booking-note">📝 ${esc(t('guestNote'))}: ${esc(b.note)}</div>` : ''}
            ${badges}
            ${buttons}
            ${review}
            ${reminder}
            ${askReview}
        </div>`;
    }
    list.innerHTML = html;
    filterBookings($('booking-search').value);
}

const toMinutes = (time) => { const [h, m] = String(time).split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const findBooking = (id) => st.bookings.find(b => b.id === id);

// ── BOOKING MODAL ──
async function openModal(mode, id) {
    const isFanzone = st.res && st.res.venueType === 'fanzone';
    $('m-match-row').style.display = isFanzone ? '' : 'none';
    $('m-datetime-row').style.display = isFanzone ? 'none' : '';
    $('m-duration-row').style.display = isFanzone ? 'none' : '';

    if (isFanzone) {
        const sel = $('m-match');
        sel.innerHTML = `<option value="">${esc(t('selectMatch'))}</option>`;
        try {
            const snap = await getDocs(collection(db, 'restaurants', st.resId, 'matches'));
            const matches = snap.docs.map(d => ({ id: d.id, ...d.data() }))
                .sort((a, b) => a.date === b.date ? String(a.time).localeCompare(String(b.time)) : String(a.date).localeCompare(String(b.date)));
            matches.forEach(m => {
                const opt = document.createElement('option');
                const label = `${m.emoji || ''} ${m.team1 || ''}${m.team2 ? ` ${t('vs')} ${m.team2}` : ''}`.trim();
                opt.value = m.id;
                opt.textContent = `${label} — ${m.date} ${m.time}`;
                opt.dataset.date = m.date;
                opt.dataset.time = m.time;
                opt.dataset.name = label;
                sel.appendChild(opt);
            });
        } catch (e) { console.error(e); }
    } else {
        const timeSelect = $('m-time');
        timeSelect.innerHTML = '';
        // Stop before closing time. "24:00" is not a valid time, and the rules refuse it.
        for (let i = st.openTime; i < Math.min(st.closeTime, 24); i++) {
            for (const mm of ['00', '30']) {
                const o = document.createElement('option');
                o.value = o.textContent = `${i}:${mm}`;
                timeSelect.appendChild(o);
            }
        }
        $('m-date').min = damascusDateStr();
    }

    const b = mode === 'edit' ? findBooking(id) : null;
    if (b) {
        $('modal-title').textContent = t('editBooking');
        $('edit-id').value = b.id;
        $('m-name').value = b.name || '';
        $('m-phone').value = b.phone || '';
        $('m-date').value = b.date || '';
        if (![...$('m-time').options].some(o => o.value === b.time) && b.time) {
            const o = document.createElement('option'); o.value = o.textContent = b.time; $('m-time').appendChild(o);
        }
        $('m-time').value = b.time || '';
        $('m-guests').value = b.persons || 2;
        $('m-duration').value = b.duration || 3;
        if (isFanzone && b.matchId) $('m-match').value = b.matchId;
    } else {
        $('modal-title').textContent = t('newReservation');
        $('edit-id').value = '';
        $('m-name').value = '';
        $('m-phone').value = '';
        $('m-date').value = damascusDateStr();
        $('m-guests').value = 2;
        $('m-duration').value = 3;
    }
    $('booking-modal').style.display = 'flex';
}

function closeModal() { $('booking-modal').style.display = 'none'; }

async function saveBooking() {
    const id = $('edit-id').value;
    const name = $('m-name').value.trim() || t('walkIn');
    const phone = $('m-phone').value.trim() || 'N/A';
    const isFanzone = st.res && st.res.venueType === 'fanzone';
    let date, time, matchId, matchName, duration;

    if (isFanzone) {
        const sel = $('m-match');
        const opt = sel.options[sel.selectedIndex];
        if (!sel.value) return alert(t('pickMatch'));
        date = opt.dataset.date; time = opt.dataset.time; matchId = sel.value; matchName = opt.dataset.name; duration = 3;
    } else {
        date = $('m-date').value;
        time = $('m-time').value;
        duration = Number($('m-duration').value) || 3;
    }
    const persons = parseInt($('m-guests').value, 10) || 1;
    if (!date || !time) return alert(t('dateTimeRequired'));

    const btn = document.querySelector('#booking-modal .btn-save');
    const original = btn.textContent;
    btn.textContent = t('saving');
    try {
        if (id) {
            const update = { name, phone, date, time, persons, duration };
            if (matchId) { update.matchId = matchId; update.matchName = matchName; }
            await updateDoc(doc(db, 'reservations', id), update);
        } else {
            const data = {
                restaurant: st.restaurant, name, phone, date, time, persons, duration,
                status: 'Accepted', source: 'Manager', createdAt: serverTimestamp(),
            };
            if (matchId) { data.matchId = matchId; data.matchName = matchName; data.venueType = 'fanzone'; }
            await addDoc(collection(db, 'reservations'), data);
        }
        closeModal();
    } catch (e) {
        alert(t('error', { msg: e.message }));
    } finally {
        btn.textContent = original;
    }
}

async function updateBookingStatus(id, status) {
    const b = findBooking(id);
    if (!b) return;
    if (status === 'No-Show' && !confirm(t('confirmNoShow'))) return;
    if (status === 'Finished' && !confirm(t('confirmFinish'))) return;
    const sendWa = (status === 'Accepted' || status === 'Declined') && b.phone && b.phone !== 'N/A';
    try {
        await updateDoc(doc(db, 'reservations', id), { status });
        if (sendWa) {
            const arName = st.restaurantAr || st.restaurant;
            const when = `${b.date} ${b.time}`;
            const msg = status === 'Accepted'
                ? `Hello ${b.name}, your reservation at ${st.restaurant} on ${when} for ${b.persons} is CONFIRMED! ✅\nSee or cancel it: ${bookingLink(b)}\n\nمرحبًا ${b.name}، تم تأكيد حجزك في ${arName} بتاريخ ${when} لـ ${b.persons} ضيوف! ✅\nلعرض الحجز أو إلغائه: ${bookingLink(b)}`
                : `Hello ${b.name}, unfortunately we cannot accept your reservation at ${st.restaurant} on ${when}. ❌\nمرحبًا ${b.name}، للأسف لا يمكننا قبول حجزك في ${arName} بتاريخ ${when}. ❌`;
            window.open(waLink(b.phone, msg), '_blank');
        }
    } catch (e) {
        alert(t('error', { msg: e.message }));
    }
}

function askForReview(id) {
    const b = findBooking(id);
    if (!b) return;
    const arName = st.restaurantAr || st.restaurant;
    const link = bookingLink(b);
    const msg = `Hi ${b.name}, thank you for dining at ${st.restaurant}! We'd love your feedback. Leave a review here: ${link}\n\nمرحبًا ${b.name}، شكرًا لزيارتك ${arName}! نود سماع رأيك. أضف تقييمك من هنا: ${link}`;
    window.open(waLink(b.phone, msg), '_blank');
}

function sendReminder(id) {
    const b = findBooking(id);
    if (!b) return;
    const arName = st.restaurantAr || st.restaurant;
    const link = bookingLink(b);
    const msg = `Hi ${b.name}, this is a reminder that you have a reservation at ${st.restaurant} on ${b.date} at ${b.time} for ${b.persons} guest(s). We look forward to seeing you! 😊\nYour booking: ${link}\n\nمرحبًا ${b.name}، نذكرك بحجزك في ${arName} بتاريخ ${b.date} الساعة ${b.time} لـ ${b.persons} ضيوف. نتطلع لرؤيتك! 😊\nحجزك: ${link}`;
    window.open(waLink(b.phone, msg), '_blank');
}

async function archiveBooking(id) {
    if (!confirm(t('confirmArchive'))) return;
    try { await updateDoc(doc(db, 'reservations', id), { archived: true }); }
    catch (e) { alert(t('error', { msg: e.message })); }
}

// ── SEARCH & TABS ──
function filterBookings(text) {
    const q = String(text || '').toLowerCase().trim();
    document.querySelectorAll('.booking-card').forEach(card => {
        card.style.display = !q || card.innerText.toLowerCase().includes(q) ? '' : 'none';
    });
    document.querySelectorAll('.date-header').forEach(header => {
        let next = header.nextElementSibling, visible = false;
        while (next && !next.classList.contains('date-header')) {
            if (next.style.display !== 'none') visible = true;
            next = next.nextElementSibling;
        }
        header.style.display = visible ? '' : 'none';
    });
}

function setView(view) {
    st.view = view;
    $('booking-search').value = '';
    $('search-bar').style.display = ['active', 'past', 'history'].includes(view) ? '' : 'none';
    ['active', 'past', 'history', 'blocked', 'waitlist', 'profile'].forEach(v => $(`tab-${v}`).classList.toggle('active', v === view));
    $('bookings-list').classList.toggle('hidden', ['blocked', 'waitlist', 'profile'].includes(view));
    $('blocked-panel').classList.toggle('hidden', view !== 'blocked');
    $('waitlist-panel').classList.toggle('hidden', view !== 'waitlist');
    $('profile-panel').classList.toggle('hidden', view !== 'profile');

    if (view === 'blocked') {
        $('block-date').setAttribute('min', damascusDateStr());
        loadResDoc().then(renderCurrentBlocks);
        renderBlockSlotGrid();
    } else if (view === 'waitlist') {
        loadWaitlist();
    } else if (view === 'profile') {
        loadProfileEditor();
    } else {
        renderBookings();
    }
}

// ── BLOCKED DATES & SLOTS ──
function setBlockType(type) {
    st.blockType = type;
    const full = $('block-type-full'), slots = $('block-type-slots');
    full.classList.toggle('active', type === 'full');
    slots.classList.toggle('active', type === 'slots');
    full.style.borderColor = type === 'full' ? 'var(--charcoal)' : 'var(--border)';
    slots.style.borderColor = type === 'slots' ? 'var(--charcoal)' : 'var(--border)';
    $('slot-picker').classList.toggle('hidden', type !== 'slots');
    if (type === 'slots') renderBlockSlotGrid();
}

function renderBlockSlotGrid() {
    const grid = $('block-slot-grid');
    const date = $('block-date').value;
    if (!date) {
        grid.innerHTML = `<div style="grid-column:1/-1; text-align:center; color:var(--text-hint); font-size:0.82rem; padding:10px;">${esc(t('selectDateFirst'))}</div>`;
        return;
    }
    const already = (st.res && st.res.blockedSlots && st.res.blockedSlots[date]) || [];
    let html = '';
    for (let h = st.openTime; h < st.closeTime; h++) {
        for (const m of ['00', '30']) {
            const slot = `${h}:${m}`;
            const isAlready = already.includes(slot);
            let cls = 'block-slot-btn';
            if (isAlready) cls += ' already-blocked';
            else if (st.blockSlots.has(slot)) cls += ' selected';
            html += `<button type="button" class="${cls}" ${isAlready ? 'disabled' : `data-action="toggleBlockSlot" data-slot="${slot}"`}>${slot}</button>`;
        }
    }
    grid.innerHTML = html;
}

async function saveBlock() {
    const date = $('block-date').value;
    if (!date) return alert(t('pickDateFirst'));
    if (!st.resId) { await loadResDoc(); if (!st.resId) return alert(t('notLoaded')); }
    const resRef = doc(db, 'restaurants', st.resId);
    try {
        if (st.blockType === 'full') {
            const closedDates = [...(st.res.closedDates || [])];
            if (closedDates.includes(date)) return showBlockMsg(t('alreadyBlocked'));
            closedDates.push(date);
            const blockedSlots = { ...(st.res.blockedSlots || {}) };
            delete blockedSlots[date];
            await updateDoc(resRef, { closedDates, blockedSlots });
            st.res.closedDates = closedDates;
            st.res.blockedSlots = blockedSlots;
            showBlockMsg(t('dayBlocked', { date }));
        } else {
            if (!st.blockSlots.size) return alert(t('pickSlot'));
            const blockedSlots = { ...(st.res.blockedSlots || {}) };
            blockedSlots[date] = [...new Set([...(blockedSlots[date] || []), ...st.blockSlots])].sort(sortTimes);
            await updateDoc(resRef, { blockedSlots });
            st.res.blockedSlots = blockedSlots;
            const n = st.blockSlots.size;
            st.blockSlots.clear();
            showBlockMsg(t('slotsBlocked', { n, date }));
        }
        $('block-date').value = '';
        renderCurrentBlocks();
        renderBlockSlotGrid();
    } catch (e) {
        alert(t('error', { msg: e.message }));
    }
}

const sortTimes = (a, b) => toMinutes(a) - toMinutes(b);

function showBlockMsg(text) {
    const el = $('block-save-msg');
    el.textContent = text;
    el.style.display = 'block';
    setTimeout(() => { el.style.display = 'none'; }, 3000);
}

function renderCurrentBlocks() {
    const box = $('current-blocks-list');
    if (!st.res) return;
    const today = damascusDateStr();
    const entries = [];
    (st.res.closedDates || []).filter(d => d >= today).sort().forEach(d => entries.push({ date: d, type: 'full' }));
    const slots = st.res.blockedSlots || {};
    Object.keys(slots).filter(d => d >= today).sort().forEach(d => {
        if (slots[d] && slots[d].length) entries.push({ date: d, type: 'slots', slots: slots[d] });
    });
    if (!entries.length) {
        box.innerHTML = `<div class="empty-state" style="padding:20px 0;"><div class="icon">✅</div>${esc(t('noBlocks'))}</div>`;
        return;
    }
    box.innerHTML = entries.map(e => {
        const label = e.type === 'full'
            ? `<span style="color:var(--red); font-weight:700;">${esc(t('fullDayBlocked'))}</span>`
            : `<span style="color:var(--orange); font-weight:700;">${esc(t('nSlots', { n: e.slots.length, list: e.slots.join(', ') }))}</span>`;
        return `
        <div class="block-item">
            <div style="flex:1; min-width:0;">
                <div class="block-item-date">${esc(formatDate(e.date, LANG, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }))}</div>
                <div class="block-item-type">${label}</div>
            </div>
            <button type="button" class="btn-unblock" data-action="removeBlock" data-date="${esc(e.date)}" data-type="${e.type}">${esc(t('remove'))}</button>
        </div>`;
    }).join('');
}

async function removeBlock(date, type) {
    if (!confirm(t('removeBlock', { date })) || !st.resId) return;
    const resRef = doc(db, 'restaurants', st.resId);
    try {
        if (type === 'full') {
            const closedDates = (st.res.closedDates || []).filter(d => d !== date);
            await updateDoc(resRef, { closedDates });
            st.res.closedDates = closedDates;
            if (date === damascusDateStr()) setPauseButton(false);
        } else {
            const blockedSlots = { ...(st.res.blockedSlots || {}) };
            delete blockedSlots[date];
            await updateDoc(resRef, { blockedSlots });
            st.res.blockedSlots = blockedSlots;
        }
        renderCurrentBlocks();
    } catch (e) { alert(t('error', { msg: e.message })); }
}

// ── PROFILE EDITOR ──
async function loadProfileEditor() {
    if (!st.resId) await loadResDoc();
    if (!st.res) return;
    $('prof-description').value = st.res.description || '';
    $('prof-description-ar').value = st.res.descriptionAr || '';
    $('prof-phone').value = st.res.phone || '';
    $('prof-map').value = st.res.mapUrl || '';
    $('prof-menu-pdf').value = st.res.menuPdfUrl || '';
    st.gallery = [...(st.res.gallery || [])];
    st.menuImages = [...(st.res.menuImages || [])];
    renderGalleryPreview();
    renderMenuPreview();
    const isFanzone = st.res.venueType === 'fanzone';
    $('staff-matches-section').style.display = isFanzone ? 'block' : 'none';
    if (isFanzone) loadStaffMatchesList();
}

function renderGalleryPreview() {
    const box = $('gallery-preview');
    if (!st.gallery.length) {
        box.innerHTML = `<div style="grid-column:1/-1; color:var(--text-hint); font-size:0.78rem; text-align:center; padding:10px 0;">${esc(t('noGallery'))}</div>`;
        return;
    }
    box.innerHTML = st.gallery.map((img, i) => `
        <div style="position:relative; aspect-ratio:4/3;">
            <div style="width:100%; height:100%; background-image:${bgUrl(img)}; background-size:cover; background-position:center; border-radius:var(--radius-sm); border:1px solid var(--border);"></div>
            <button type="button" data-action="removeGalleryImg" data-index="${i}" aria-label="${esc(t('remove'))}" style="position:absolute; top:4px; inset-inline-end:4px; background:rgba(192,57,43,0.9); color:white; border:none; border-radius:50%; width:22px; height:22px; font-size:0.7rem; cursor:pointer; display:flex; align-items:center; justify-content:center;">✕</button>
        </div>`).join('');
}

function renderMenuPreview() {
    const box = $('menu-preview');
    if (!st.menuImages.length) {
        box.innerHTML = `<div style="color:var(--text-hint); font-size:0.78rem; text-align:center; padding:8px 0;">${esc(t('noMenu'))}</div>`;
        return;
    }
    box.innerHTML = st.menuImages.map((img, i) => `
        <div style="position:relative;">
            <img src="${safeUrl(img)}" alt="" style="width:100%; border-radius:var(--radius-sm); border:1px solid var(--border);" loading="lazy">
            <button type="button" data-action="removeMenuImg" data-index="${i}" style="position:absolute; top:8px; inset-inline-end:8px; background:rgba(192,57,43,0.9); color:white; border:none; border-radius:20px; padding:4px 10px; font-size:0.72rem; font-weight:700; cursor:pointer;">${esc(t('remove'))}</button>
        </div>`).join('');
}

function addUrl(inputId, list, render) {
    const url = $(inputId).value.trim();
    if (!url) return;
    if (!/^https:\/\//i.test(url)) return alert(t('badUrl'));
    list.push(url);
    $(inputId).value = '';
    render();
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

async function uploadTo(folder, file, btnId, maxWidth, quality, ratio, list, render) {
    if (!file) return;
    const btn = $(btnId);
    const label = btn.textContent;
    btn.textContent = '⏳';
    btn.disabled = true;
    try {
        const blob = await compressImage(file, maxWidth, quality, ratio);
        const safeName = file.name.replace(/[^\w.\-]+/g, '_').slice(-60);
        const storageRef = ref(storage, `${folder}/${st.resId}/${Date.now()}_${safeName}`);
        await uploadBytes(storageRef, blob, { contentType: 'image/jpeg' });
        list.push(await getDownloadURL(storageRef));
        render();
    } catch (e) {
        alert(t('uploadFailed', { msg: e.message }));
    } finally {
        btn.textContent = label;
        btn.disabled = false;
    }
}

async function saveProfile() {
    if (!st.resId) return alert(t('notLoaded'));
    const btn = $('btn-save-profile');
    const msg = $('profile-save-msg');
    const mapUrl = $('prof-map').value.trim();
    const menuPdfUrl = $('prof-menu-pdf').value.trim();
    if ((mapUrl && !/^https:\/\//i.test(mapUrl)) || (menuPdfUrl && !/^https?:\/\//i.test(menuPdfUrl))) return alert(t('badUrl'));
    const update = {
        description: $('prof-description').value.trim(),
        descriptionAr: $('prof-description-ar').value.trim(),
        phone: $('prof-phone').value.trim(),
        mapUrl,
        menuPdfUrl,
        gallery: st.gallery,
        menuImages: st.menuImages,
    };
    btn.textContent = t('saving');
    btn.disabled = true;
    try {
        await updateDoc(doc(db, 'restaurants', st.resId), update);
        Object.assign(st.res, update);
        msg.textContent = t('profileSaved');
        msg.style.display = 'block';
        setTimeout(() => { msg.style.display = 'none'; }, 3500);
    } catch (e) {
        alert(t('saveFailed', { msg: e.message }));
    } finally {
        btn.textContent = t('saveProfile');
        btn.disabled = false;
    }
}

// ── FAN ZONE MATCHES ──
async function loadStaffMatchesList() {
    const list = $('staff-matches-list');
    list.innerHTML = `<div style="color:var(--text-hint); font-size:0.82rem; text-align:center; padding:10px 0;">${esc(t('loading'))}</div>`;
    try {
        const snap = await getDocs(collection(db, 'restaurants', st.resId, 'matches'));
        if (snap.empty) {
            list.innerHTML = `<div style="color:var(--text-hint); font-size:0.82rem; text-align:center; padding:10px 0;">${esc(t('noMatchesYet'))}</div>`;
            return;
        }
        const today = damascusDateStr();
        list.innerHTML = snap.docs.map(d => ({ id: d.id, ...d.data() }))
            .sort((a, b) => a.date === b.date ? String(a.time).localeCompare(String(b.time)) : String(a.date).localeCompare(String(b.date)))
            .map(m => {
                const isPast = m.date < today;
                const title = `${m.emoji || ''} ${m.team1 || ''}${m.team2 ? ` ${t('vs')} ${m.team2}` : ''}`;
                return `
                <div style="display:flex; align-items:center; justify-content:space-between; padding:12px 14px; background:${isPast ? 'var(--input-bg)' : 'white'}; border:1px solid var(--border); border-radius:var(--radius-md); margin-bottom:8px; opacity:${isPast ? '0.5' : '1'};">
                    <div>
                        <div style="font-weight:700; font-size:0.88rem;">${esc(title)}</div>
                        <div style="font-size:0.72rem; color:var(--text-muted); margin-top:2px;">📅 ${esc(m.date)} · ⏰ ${esc(m.time)} · 🎟 ${esc(t('spotsN', { n: m.capacity }))}${isPast ? ' · ' + esc(t('past')) : ''}</div>
                    </div>
                    <button type="button" data-action="staffDeleteMatch" data-id="${esc(m.id)}" style="background:rgba(192,57,43,0.08); color:var(--red); border:none; border-radius:var(--radius-sm); padding:6px 12px; font-size:0.72rem; font-weight:700; cursor:pointer; flex-shrink:0;">${esc(t('remove'))}</button>
                </div>`;
            }).join('');
    } catch (e) {
        console.error(e);
        list.innerHTML = `<div style="color:var(--red); font-size:0.82rem; text-align:center;">${esc(t('matchesError'))}</div>`;
    }
}

function updateMatchForm() {
    const type = $('staff-match-type').value;
    const forms = {
        sport: ['team1', 'team2', 'ph_team1', 'ph_team2', '⚽'],
        cinema: ['movie', 'subtitle', 'ph_movie', 'ph_movieSub', '🎬'],
        concert: ['artist', 'eventTitle', 'ph_artist', 'ph_concert', '🎵'],
        other: ['eventName', 'subtitle', 'ph_event', 'ph_eventSub', '🏆'],
    };
    const [l1, l2, p1, p2, emoji] = forms[type] || forms.other;
    $('label-team1').textContent = t(l1);
    $('label-team2').textContent = t(l2);
    $('staff-match-team1').placeholder = t(p1);
    $('staff-match-team2').placeholder = t(p2);
    $('staff-match-emoji').value = emoji;
}

async function staffAddMatch() {
    const team1 = $('staff-match-team1').value.trim();
    const team2 = $('staff-match-team2').value.trim();
    const date = $('staff-match-date').value;
    const time = $('staff-match-time').value;
    const emoji = $('staff-match-emoji').value;
    const capacity = parseInt($('staff-match-capacity').value, 10);
    const eventType = $('staff-match-type').value;
    if (!team1 || !date || !time || !capacity) return alert(t('fillAll'));
    if (!st.resId) return alert(t('notLoaded'));
    try {
        await addDoc(collection(db, 'restaurants', st.resId, 'matches'), { team1, team2, date, time, emoji, capacity, eventType, createdAt: serverTimestamp() });
        ['staff-match-team1', 'staff-match-team2', 'staff-match-date', 'staff-match-time', 'staff-match-capacity'].forEach(id => { $(id).value = ''; });
        const msg = $('staff-match-msg');
        msg.textContent = t('added', { name: `${emoji} ${team2 ? `${team1} ${t('vs')} ${team2}` : team1}` });
        msg.style.display = 'block';
        setTimeout(() => { msg.style.display = 'none'; }, 3000);
        loadStaffMatchesList();
    } catch (e) { alert(t('error', { msg: e.message })); }
}

async function staffDeleteMatch(id) {
    if (!confirm(t('removeMatch'))) return;
    try {
        await deleteDoc(doc(db, 'restaurants', st.resId, 'matches', id));
        loadStaffMatchesList();
    } catch (e) { alert(t('error', { msg: e.message })); }
}

// ── WAITLIST ──
let waitlistEntries = [];
async function loadWaitlist() {
    const box = $('waitlist-container');
    box.innerHTML = `<div class="empty-state"><div class="icon">⏳</div>${esc(t('loading'))}</div>`;
    try {
        const snap = await getDocs(query(collection(db, 'waitlist'), where('restaurant', '==', st.restaurant)));
        waitlistEntries = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        if (!waitlistEntries.length) {
            box.innerHTML = `<div class="empty-state"><div class="icon">✅</div>${esc(t('noWaitlist'))}</div>`;
            return;
        }
        const groups = {};
        waitlistEntries.forEach(w => {
            const key = `${w.date}__${w.time}`;
            (groups[key] = groups[key] || { date: w.date, time: w.time, entries: [] }).entries.push(w);
        });
        const today = damascusDateStr();
        let html = '';
        Object.values(groups)
            .sort((a, b) => a.date !== b.date ? a.date.localeCompare(b.date) : toMinutes(a.time) - toMinutes(b.time))
            .forEach(g => {
                if (g.date < today) return;
                html += `<div class="wl-group-header">📅 ${esc(formatDate(g.date, LANG))} &nbsp;·&nbsp; 🕒 ${esc(g.time)} &nbsp;·&nbsp; ${esc(t('waiting', { n: g.entries.length }))}</div>`;
                g.entries.forEach(w => {
                    const added = w.createdAt?.toDate ? formatDate(w.createdAt.toDate().toISOString().slice(0, 10), LANG, { day: 'numeric', month: 'numeric', year: 'numeric' }) : '';
                    html += `
                    <div class="wl-card ${w.contacted ? 'contacted' : ''}" id="wl-card-${esc(w.id)}">
                        <div style="flex:1; min-width:0;">
                            <div class="wl-name">${esc(w.name)}${w.contacted ? esc(t('contacted')) : ''}</div>
                            <div class="wl-meta"><span dir="ltr">📞 ${esc(w.phone)}</span> &nbsp;·&nbsp; ${esc(t('addedOn', { date: added }))}</div>
                        </div>
                        <div class="wl-actions">
                            <button type="button" class="btn-wl-contact" data-action="contactWaitlist" data-id="${esc(w.id)}">${esc(t('whatsapp'))}</button>
                            <button type="button" class="btn-wl-contact" style="background:var(--gold); color:var(--charcoal);" data-action="bookFromWaitlist" data-id="${esc(w.id)}">${esc(t('book'))}</button>
                            <button type="button" class="btn-wl-remove" data-action="removeWaitlist" data-id="${esc(w.id)}" aria-label="${esc(t('remove'))}">✕</button>
                        </div>
                    </div>`;
                });
            });
        box.innerHTML = html || `<div class="empty-state"><div class="icon">✅</div>${esc(t('noUpcomingWaitlist'))}</div>`;
    } catch (e) {
        console.error(e);
        box.innerHTML = `<div class="empty-state" style="color:var(--red);">${esc(t('waitlistError'))}</div>`;
    }
}

async function contactWaitlist(id) {
    const w = waitlistEntries.find(x => x.id === id);
    if (!w) return;
    const arName = st.restaurantAr || st.restaurant;
    const msg = `A spot has opened up at ${st.restaurant} on ${w.date} at ${w.time}. Would you like to book it? 🎉\nتم توفر مقعد في ${arName} بتاريخ ${w.date} الساعة ${w.time}. هل تريد حجزه؟ 🎉`;
    window.open(waLink(w.phone, msg), '_blank');
    try {
        await updateDoc(doc(db, 'waitlist', id), { contacted: true });
        $(`wl-card-${id}`)?.classList.add('contacted');
    } catch (e) { console.error(e); }
}

async function removeWaitlist(id) {
    if (!confirm(t('removeWaitlist'))) return;
    try {
        await deleteDoc(doc(db, 'waitlist', id));
        $(`wl-card-${id}`)?.remove();
    } catch (e) { alert(t('error', { msg: e.message })); }
}

async function bookFromWaitlist(id) {
    const w = waitlistEntries.find(x => x.id === id);
    if (!w) return;
    const persons = parseInt(w.persons, 10) || 2;
    const duration = Number(w.duration) || 2;
    if (!confirm(t('bookFromWaitlist', { name: w.name, date: w.date, time: w.time, n: persons }))) return;
    try {
        const refDoc = await addDoc(collection(db, 'reservations'), {
            restaurant: st.restaurant, name: w.name, phone: w.phone, date: w.date, time: w.time,
            persons, duration, status: 'Accepted', source: 'Waitlist', lang: w.lang || LANG, createdAt: serverTimestamp(),
        });
        await deleteDoc(doc(db, 'waitlist', id));
        $(`wl-card-${id}`)?.remove();
        const link = bookingLink({ id: refDoc.id, lang: w.lang });
        const arName = st.restaurantAr || st.restaurant;
        const msg = `Hello ${w.name}, your reservation at ${st.restaurant} on ${w.date} at ${w.time} for ${persons} guest(s) is CONFIRMED! ✅\nSee or cancel it: ${link}\nمرحبًا ${w.name}، تم تأكيد حجزك في ${arName} بتاريخ ${w.date} الساعة ${w.time} لـ ${persons} ضيوف! ✅\nلعرض الحجز أو إلغائه: ${link}`;
        window.open(waLink(w.phone, msg), '_blank');
    } catch (e) {
        alert(t('error', { msg: e.message }));
    }
}

// ── WIRING ──
bindActions({
    login, logout,
    setView: (el) => setView(el.dataset.view),
    togglePauseToday,
    status: (el) => updateBookingStatus(el.dataset.id, el.dataset.status),
    openModal: (el) => openModal(el.dataset.mode, el.dataset.id),
    closeModal,
    saveBooking,
    archive: (el) => archiveBooking(el.dataset.id),
    askForReview: (el) => askForReview(el.dataset.id),
    sendReminder: (el) => sendReminder(el.dataset.id),
    setBlockType: (el) => setBlockType(el.dataset.type),
    toggleBlockSlot: (el) => {
        const s = el.dataset.slot;
        if (st.blockSlots.has(s)) st.blockSlots.delete(s); else st.blockSlots.add(s);
        renderBlockSlotGrid();
    },
    saveBlock,
    removeBlock: (el) => removeBlock(el.dataset.date, el.dataset.type),
    pickFile: (el) => $(el.dataset.target).click(),
    addGalleryUrl: () => addUrl('prof-gallery-url', st.gallery, renderGalleryPreview),
    addMenuUrl: () => addUrl('prof-menu-url', st.menuImages, renderMenuPreview),
    removeGalleryImg: (el) => { st.gallery.splice(Number(el.dataset.index), 1); renderGalleryPreview(); },
    removeMenuImg: (el) => { st.menuImages.splice(Number(el.dataset.index), 1); renderMenuPreview(); },
    saveProfile,
    staffAddMatch,
    staffDeleteMatch: (el) => staffDeleteMatch(el.dataset.id),
    contactWaitlist: (el) => contactWaitlist(el.dataset.id),
    removeWaitlist: (el) => removeWaitlist(el.dataset.id),
    bookFromWaitlist: (el) => bookFromWaitlist(el.dataset.id),
});

$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
$('booking-search').addEventListener('input', (e) => filterBookings(e.target.value));
$('block-date').addEventListener('change', () => { st.blockSlots.clear(); if (st.blockType === 'slots') renderBlockSlotGrid(); });
$('staff-match-type').addEventListener('change', updateMatchForm);
$('prof-gallery-file').addEventListener('change', (e) => uploadTo('gallery', e.target.files[0], 'gallery-upload-btn', 800, 0.8, 1, st.gallery, renderGalleryPreview));
$('prof-menu-file').addEventListener('change', (e) => uploadTo('menu', e.target.files[0], 'menu-upload-btn', 1200, 0.85, 4 / 3, st.menuImages, renderMenuPreview));
document.querySelectorAll('.prof-textarea').forEach(el => el.addEventListener('input', () => { el.style.borderColor = 'var(--gold)'; }));

// Phones block sound until the first tap; play-and-pause once to allow it.
$('notif-sound').src = AUDIO_SRC;
const unlockSound = () => {
    const sound = $('notif-sound');
    sound.muted = true;
    sound.play().then(() => { sound.pause(); sound.currentTime = 0; sound.muted = false; }).catch(() => {});
    document.removeEventListener('click', unlockSound);
    document.removeEventListener('touchstart', unlockSound);
};
document.addEventListener('click', unlockSound);
document.addEventListener('touchstart', unlockSound);
setInterval(recalculateDashboard, 10000);
renderBlockSlotGrid();
