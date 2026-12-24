// Admin "Growth" tab: the numbers that show whether Tawelty is working and growing.
//
// Two sources, both read only by the admin (see firestore.rules):
//  1) events       anonymous visit steps from js/track.js (views, searches, booking steps)
//  2) reservations the real bookings, with their outcome (accepted, seated, no-show…)
//
// Raw events pile up, so a finished day is turned into one summary document
// (stats_daily/{day}) the first time this tab looks at it. After that the day is
// read from its summary (1 read instead of hundreds). Raw events older than
// KEEP_RAW_DAYS can then be deleted with the housekeeping button.
//
// Guest names and phone numbers are never shown here. Repeat diners are worked
// out in this browser from phone numbers and only the counts are displayed.
import { db } from './fb-app.js';
import {
    collection, getDocs, doc, setDoc, query, where, orderBy, limit, writeBatch, serverTimestamp
} from './fb-firestore.js';
import { esc, bindActions, $ } from './utils.js';
import { damascusDateStr, addDays } from './time.js';
import { campaignLabels } from './share-links.js';
import { venueSettings, nightOf, currentNight } from './booking-core.js';

const KEEP_RAW_DAYS = 90;
const SUMMARY_VERSION = 1;

const g = {
    from: '', to: '',
    data: null,          // { reservations, restaurants, waitlist, requests } read once per refresh
    busy: false,
};

// ── DATES (Damascus, UTC methods only) ──
const today = () => damascusDateStr();
const dayOfTs = (ts) => {
    const ms = ts && typeof ts.toMillis === 'function' ? ts.toMillis() : 0;
    return ms ? new Date(ms + 3 * 3600e3).toISOString().slice(0, 10) : '';
};
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
function dayList(from, to) {
    const out = [];
    for (let d = from; d <= to && out.length < 400; d = addDays(d, 1)) out.push(d);
    return out;
}
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) + '%' : '–');
const num = (n) => (Number(n) || 0).toLocaleString('en-US');

// ==========================================
// EVENTS → SUMMARY
// ==========================================
// Anyone can send a visit record, so its words may be anything, even "constructor".
// Counters without a prototype treat every word as a plain word.
const counter = () => Object.create(null);
const emptySummary = () => ({
    v: SUMMARY_VERSION, total: 0, sessions: 0, returning: 0, appSessions: 0,
    ev: counter(), venue: counter(), src: counter(), lang: counter(), dev: counter(), cmp: counter(), q: counter(), q0: counter(), full: counter(),
});
const bump = (obj, key, n = 1) => { if (key !== undefined && key !== '') obj[key] = (obj[key] || 0) + n; };

export function summarize(events) {
    const s = emptySummary();
    for (const e of events) {
        if (!e || !e.e) continue;
        s.total++;
        bump(s.ev, e.e);
        if (e.v) { s.venue[e.v] = s.venue[e.v] || counter(); bump(s.venue[e.v], e.e); }
        if (e.ns === true) {
            // The first step of a visit carries the visit's details.
            s.sessions++;
            if (e.ret) s.returning++;
            if (e.pwa) s.appSessions++;
            bump(s.src, e.src || 'direct');
            bump(s.lang, e.lang || 'en');
            bump(s.dev, e.dev || 'desktop');
            if (e.cmp) bump(s.cmp, e.cmp);
        }
        if (e.e === 'search' && e.q) { bump(s.q, e.q); if (e.n === 0) bump(s.q0, e.q); }
        if (e.e === 'slots_full' && e.v) bump(s.full, e.v);
    }
    return s;
}

function mergeInto(total, s) {
    if (!s) return total;
    ['total', 'sessions', 'returning', 'appSessions'].forEach(k => { total[k] += s[k] || 0; });
    ['ev', 'src', 'lang', 'dev', 'cmp', 'q', 'q0', 'full'].forEach(k => {
        Object.entries(s[k] || {}).forEach(([key, n]) => bump(total[k], key, n));
    });
    Object.entries(s.venue || {}).forEach(([v, evs]) => {
        total.venue[v] = total.venue[v] || counter();
        Object.entries(evs).forEach(([e, n]) => bump(total.venue[v], e, n));
    });
    return total;
}

// Keeps the saved summary small: the 100 most common search words.
function trimForSaving(s) {
    const top = (obj) => Object.fromEntries(Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, 100));
    return { ...s, q: top(s.q), q0: top(s.q0) };
}

async function readDayEvents(day) {
    const snap = await getDocs(query(collection(db, 'events'), where('day', '==', day)));
    return snap.docs.map(d => d.data());
}

// Summaries for every day from..to. Days up to the day before yesterday are
// final: their summary is saved once and reused. Yesterday and today are read
// live (phones that were offline may still send yesterday's steps).
async function eventSummaries(from, to, onProgress) {
    const lastFinal = addDays(today(), -2);
    const saved = {};
    const snap = await getDocs(query(collection(db, 'stats_daily'), where('day', '>=', from), where('day', '<=', to)));
    snap.forEach(d => {
        const x = d.data();
        try { if (x.v === SUMMARY_VERSION && x.json) saved[x.day] = JSON.parse(x.json); } catch { /* rebuild below */ }
    });
    const days = dayList(from, to);
    const out = {};
    let done = 0;
    const work = days.map(day => async () => {
        if (saved[day]) { out[day] = saved[day]; return; }
        const s = summarize(await readDayEvents(day));
        out[day] = s;
        if (day <= lastFinal) {
            await setDoc(doc(db, 'stats_daily', day), {
                day, v: SUMMARY_VERSION, total: s.total, sessions: s.sessions,
                json: JSON.stringify(trimForSaving(s)), savedAt: serverTimestamp(),
            });
        }
        done++;
        if (onProgress) onProgress(done);
    });
    // A few at a time, so a 90-day range doesn't fire 90 queries at once.
    for (let i = 0; i < work.length; i += 8) await Promise.all(work.slice(i, i + 8).map(f => f()));
    return out;
}

// ==========================================
// BOOKINGS
// ==========================================
async function readAll() {
    const [res, rest, wl, req] = await Promise.all([
        getDocs(collection(db, 'reservations')),
        getDocs(collection(db, 'restaurants')),
        getDocs(collection(db, 'waitlist')),
        getDocs(collection(db, 'signup_requests')),
    ]);
    const restaurants = rest.docs.map(d => ({ id: d.id, ...d.data() }));
    // A booking at 1 AM counts for the night before, by that restaurant's hours (as
    // in Overview and Reports). "tonight" is the night in progress there.
    const hours = new Map(restaurants.map(r => [r.name, venueSettings(r)]));
    const underNight = (r) => {
        const s = hours.get(r.restaurant) || venueSettings({});
        return r.date && r.time ? { ...r, ...nightOf(r.date, r.time, s), tonight: currentNight(s).date } : r;
    };
    return {
        reservations: res.docs.map(d => underNight({ id: d.id, ...d.data() })),
        restaurants,
        waitlist: wl.docs.map(d => d.data()),
        requests: req.docs.map(d => d.data()),
    };
}

const isOnline = (r) => !r.source;   // staff-added bookings carry source 'Manager' or 'Waitlist'
const phoneKey = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 7 ? d : ''; };

function outcome(r, day) {
    const todayStr = r.tonight || day;
    if (r.archived) return r.cancelledBy === 'guest' ? 'guestCancel' : 'staffCancel';
    switch (r.status) {
        case 'Declined': return 'declined';
        case 'No-Show': return 'noShow';
        case 'Seated': case 'Finished': return 'completed';
        case 'Accepted': return r.date < todayStr ? 'acceptedPast' : 'upcoming';
        default: return r.date < todayStr ? 'unanswered' : 'pending';
    }
}
const KEPT = new Set(['completed', 'upcoming', 'acceptedPast', 'pending']);
const ACCEPTED = new Set(['completed', 'upcoming', 'acceptedPast', 'noShow']);

function bookingStats(all, from, to) {
    const todayStr = today();
    const inRange = all.filter(r => r.date && r.date >= from && r.date <= to);
    const st = {
        total: inRange.length, online: 0, staffAdded: 0, guests: 0, partySum: 0, partyN: 0, lead: [],
        out: {}, onlineOut: {}, reviews: 0, ratingSum: 0, byHour: {}, perVenue: {}, madeByDay: {}, visitsByDay: {},
        diners: 0, repeatDiners: 0, multiInRange: 0,
    };
    const venue = (name) => (st.perVenue[name] = st.perVenue[name] || {
        online: 0, staffAdded: 0, completed: 0, noShow: 0, guestCancel: 0, staffCancel: 0, declined: 0,
        unanswered: 0, acceptedish: 0, decided: 0, guests: 0, reviews: 0, ratingSum: 0,
    });
    for (const r of inRange) {
        const o = outcome(r, todayStr);
        bump(st.out, o);
        const v = venue(r.restaurant || '?');
        if (isOnline(r)) {
            st.online++; v.online++;
            bump(st.onlineOut, o);
            if (ACCEPTED.has(o)) v.acceptedish++;
            if (ACCEPTED.has(o) || o === 'declined' || o === 'unanswered') v.decided++;
            const made = dayOfTs(r.createdAt);
            if (made) { const d = Math.max(0, daysBetween(made, r.date)); if (d <= 400) st.lead.push(d); }
            st.partySum += Number(r.persons) || 0; st.partyN++;
        } else { st.staffAdded++; v.staffAdded++; }
        if (o === 'completed') {
            const p = Number(r.persons) || 0;
            st.guests += p; v.guests += p; v.completed++;
            bump(st.visitsByDay, r.date);
        }
        if (o === 'noShow') v.noShow++;
        if (o === 'guestCancel') v.guestCancel++;
        if (o === 'staffCancel') v.staffCancel++;
        if (o === 'declined') v.declined++;
        if (o === 'unanswered') v.unanswered++;
        if (KEPT.has(o) || o === 'noShow') {
            const h = parseInt(String(r.time).split(':')[0], 10);
            if (Number.isFinite(h)) bump(st.byHour, h);
        }
        if (r.isReviewed && Number(r.rating)) {
            st.reviews++; st.ratingSum += Number(r.rating);
            v.reviews++; v.ratingSum += Number(r.rating);
        }
    }
    // Online requests by the day they were MADE (for the trend chart).
    for (const r of all) {
        if (!isOnline(r)) continue;
        const made = dayOfTs(r.createdAt);
        if (made >= from && made <= to) bump(st.madeByDay, made);
    }
    st.madeInRange = Object.values(st.madeByDay).reduce((a, b) => a + b, 0);

    // Repeat diners: people (by phone) with a kept booking in the range, and how
    // many of them had a kept booking on an earlier date. Only counts leave here.
    const keptAll = all.filter(r => phoneKey(r.phone) && (KEPT.has(outcome(r, todayStr))));
    const firstInRange = new Map();
    const countInRange = new Map();
    keptAll.filter(r => r.date >= from && r.date <= to).forEach(r => {
        const k = phoneKey(r.phone);
        if (!firstInRange.has(k) || r.date < firstInRange.get(k)) firstInRange.set(k, r.date);
        countInRange.set(k, (countInRange.get(k) || 0) + 1);
    });
    const earlier = new Set();
    keptAll.forEach(r => {
        const k = phoneKey(r.phone);
        if (firstInRange.has(k) && r.date < firstInRange.get(k)) earlier.add(k);
    });
    st.diners = firstInRange.size;
    st.repeatDiners = earlier.size;
    st.multiInRange = [...countInRange.values()].filter(n => n >= 2).length;
    st.lead.sort((a, b) => a - b);
    st.medianLead = st.lead.length ? st.lead[Math.floor(st.lead.length / 2)] : null;
    return st;
}

// ==========================================
// RENDER
// ==========================================
const tile = (label, value, sub) => `<div class="kpi"><b>${esc(value)}</b>${esc(label)}<span>${esc(sub)}</span></div>`;

function barList(obj, labels = {}, max = 10) {
    const rows = Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, max);
    const total = Object.values(obj).reduce((a, b) => a + b, 0);
    if (!rows.length) return '<p class="growth-empty">No data yet.</p>';
    return rows.map(([k, n]) => `
        <div class="growth-bar-row">
            <span class="growth-bar-label">${esc(Object.hasOwn(labels, k) ? labels[k] : k)}</span>
            <span class="growth-bar"><span style="width:${total ? Math.max(2, Math.round((n / total) * 100)) : 0}%"></span></span>
            <span class="growth-bar-num">${num(n)} · ${pct(n, total)}</span>
        </div>`).join('');
}

const SOURCE_LABELS = { direct: 'Direct / typed', search: 'Search engines', social: 'Social media', whatsapp: 'WhatsApp', campaign: 'Campaigns & QR', other: 'Other websites' };
const LANG_LABELS = { en: 'English page', ar: 'Arabic page' };
const DEV_LABELS = { mobile: 'Phone', tablet: 'Tablet', desktop: 'Computer' };

function funnelHtml(ev, sessions, bookings) {
    const steps = [
        ['Visits', sessions],
        ['Opened a restaurant', ev.view_venue || 0],
        ['Opened the booking form', ev.booking_open || 0],
        ['Checked a date', ev.slots_check || 0],
        ['Picked a time', ev.slot_pick || 0],
        ['Sent the request', ev.booking_done || 0],
    ];
    const top = Math.max(1, ...steps.map(s => s[1]));
    let html = steps.map(([label, n], i) => `
        <div class="growth-bar-row">
            <span class="growth-bar-label">${i + 1}. ${esc(label)}</span>
            <span class="growth-bar"><span style="width:${Math.max(2, Math.round((n / top) * 100))}%"></span></span>
            <span class="growth-bar-num">${num(n)}${i > 0 ? ` · ${pct(n, steps[i - 1][1])} of step ${i}` : ''}</span>
        </div>`).join('');
    html += `<p class="growth-note">Then, from the bookings themselves: ${num(bookings.madeInRange)} online requests made in these dates. Steps 2 to 5 count each restaurant once per visit. Visitors whose browser asks not to be tracked are not counted, so the bookings figure is the true total.</p>`;
    return html;
}

function venueTable(ev, b) {
    // Only real restaurants: a fake visit record can't add a row.
    const known = new Set(g.data.restaurants.map(r => r.name));
    const names = new Set([...Object.keys(ev.venue || {}).filter(n => known.has(n)), ...Object.keys(b.perVenue)]);
    const rows = [...names].map(name => {
        const e = ev.venue[name] || {};
        const v = b.perVenue[name] || {};
        return { name, views: e.view_venue || 0, opens: e.booking_open || 0, full: ev.full[name] || 0, calls: (e.call_click || 0), ...v };
    }).sort((a, b2) => (b2.online || 0) - (a.online || 0) || b2.views - a.views);
    if (!rows.length) return '<p class="growth-empty">No restaurants in these dates.</p>';
    return `
    <div class="growth-table-wrap"><table class="growth-table">
        <thead><tr>
            <th>Restaurant</th><th title="Visits that opened its page">Page views</th><th title="Visits that opened its booking form">Form opens</th>
            <th title="Online requests for visits in these dates">Online requests</th><th title="Online requests / page views">Conversion</th>
            <th title="Accepted out of answered requests">Accepted</th><th title="Past requests nobody answered">Unanswered</th>
            <th>Seated guests</th><th title="No-shows / (seated + no-shows)">No-show rate</th><th>Guest cancels</th>
            <th title="Times a guest found no free time">Sold out</th><th title="Taps on its phone number">Calls</th><th>Rating</th><th>Staff-added</th>
        </tr></thead>
        <tbody>${rows.map(r => `
            <tr>
                <td>${esc(r.name)}</td><td>${num(r.views)}</td><td>${num(r.opens)}</td>
                <td><strong>${num(r.online)}</strong></td><td>${pct(r.online || 0, r.views)}</td>
                <td>${pct(r.acceptedish || 0, r.decided || 0)}</td>
                <td${r.unanswered ? ' class="growth-warn"' : ''}>${num(r.unanswered)}</td>
                <td>${num(r.guests)}</td><td>${pct(r.noShow || 0, (r.completed || 0) + (r.noShow || 0))}</td>
                <td>${num(r.guestCancel)}</td><td>${num(r.full)}</td><td>${num(r.calls)}</td>
                <td>${r.reviews ? (r.ratingSum / r.reviews).toFixed(1) + ' ★ (' + r.reviews + ')' : '–'}</td>
                <td>${num(r.staffAdded)}</td>
            </tr>`).join('')}
        </tbody>
    </table></div>`;
}

// Simple column charts in plain HTML (the admin page loads no chart library).
function columns(items, { height = 160, label = (x) => x.label } = {}) {
    const top = Math.max(1, ...items.map(x => x.value));
    return `<div class="g-cols" style="height:${height}px">${items.map(x => `
        <div class="g-col" title="${esc(x.title || '')}"><div><b>${x.value ? num(x.value) : ''}</b><i style="height:${Math.round((x.value / top) * 100)}%"></i>${x.value2 !== undefined ? `<i class="g-line" style="height:${Math.round(((x.value2 || 0) / Math.max(1, x.top2 || 1)) * 100)}%"></i>` : ''}</div><span>${esc(label(x))}</span></div>`).join('')}</div>`;
}

function trendHtml(days, perDay, b) {
    // Long ranges: one column per week, so the bars stay readable on a phone.
    const groups = [];
    const step = days.length > 45 ? 7 : 1;
    for (let i = 0; i < days.length; i += step) {
        const part = days.slice(i, i + step);
        groups.push({
            label: step === 1 ? part[0].slice(8) : part[0].slice(5),
            title: step === 1 ? part[0] : `${part[0]} to ${part[part.length - 1]}`,
            value: part.reduce((n, d) => n + (perDay[d]?.sessions || 0), 0),
            requests: part.reduce((n, d) => n + (b.madeByDay[d] || 0), 0),
            seated: part.reduce((n, d) => n + (b.visitsByDay[d] || 0), 0),
        });
    }
    const top2 = Math.max(1, ...groups.map(x => x.requests));
    return columns(groups.map(x => ({ ...x, title: `${x.title}: ${x.value} visits, ${x.requests} online requests, ${x.seated} seated`, value2: x.requests, top2 })))
        + `<p class="growth-note">Gold: visits${step === 7 ? ' per week' : ' per day'}. Dark: online requests made (scaled to their own highest day). Hover or tap a column for the numbers.</p>`;
}

function hoursHtml(b) {
    // Hours after midnight follow 11 PM (1 AM is counted as hour 25).
    const hours = [...Array(34).keys()].filter(h => (h >= 10 && h < 24) || b.byHour[h]);
    return columns(hours.map(h => ({ label: String(h % 24), value: b.byHour[h] || 0, title: `${h % 24}:00` })), { height: 140 });
}

function render(days, perDay, ev, b) {
    const s = ev;
    const o = b.out;
    const on = b.onlineOut;   // acceptance is about online requests (staff-added bookings start accepted)
    const acceptedish = (on.completed || 0) + (on.upcoming || 0) + (on.acceptedPast || 0) + (on.noShow || 0);
    const answered = acceptedish + (on.declined || 0) + (on.unanswered || 0);
    const wl = g.data.waitlist.filter(w => w.date >= g.from && w.date <= g.to);
    const wlBooked = g.data.reservations.filter(r => r.source === 'Waitlist' && r.date >= g.from && r.date <= g.to).length;
    const joins = g.data.requests.filter(r => { const d = dayOfTs(r.createdAt); return d >= g.from && d <= g.to; });
    const qLabels = {};

    $('growth-body').innerHTML = `
        <div class="kpis">
            ${tile('Visits', num(s.sessions), `${pct(s.returning, s.sessions)} came back`)}
            ${tile('Online requests', num(b.madeInRange), `${pct(b.madeInRange, s.sessions)} of visits`)}
            ${tile('Requests accepted', pct(acceptedish, answered), `${num(on.unanswered || 0)} past requests never answered`)}
            ${tile('Seated guests', num(b.guests), `${num(o.completed || 0)} tables`)}
            ${tile('No-show rate', pct(o.noShow || 0, (o.completed || 0) + (o.noShow || 0)), `${num(o.noShow || 0)} no-shows`)}
            ${tile('Guest cancels', pct(o.guestCancel || 0, b.online), `${num(o.guestCancel || 0)} of ${num(b.online)} online`)}
            ${tile('Repeat diners', pct(b.repeatDiners, b.diners), `${num(b.repeatDiners)} of ${num(b.diners)} had booked before`)}
            ${tile('Rating', b.reviews ? (b.ratingSum / b.reviews).toFixed(1) + ' ★' : '–', `${num(b.reviews)} reviews`)}
        </div>
        <p class="growth-note">Visits and steps come from the site's anonymous counting (they start the day the new files go live). Bookings, outcomes and repeat diners come from the reservations themselves and cover older dates too. Booking figures use the visit date, except "Online requests", which uses the day the request was made.</p>

        <div class="box"><h2>Visits and bookings</h2>${trendHtml(days, perDay, b)}</div>

        <div class="box"><h2>Booking funnel</h2>${funnelHtml(s.ev, s.sessions, b)}</div>

        <div class="box"><h2>Restaurants</h2>${venueTable(s, b)}</div>

        <div class="growth-grid">
            <div class="box"><h2>Where visits come from</h2>${barList(s.src, SOURCE_LABELS)}</div>
            <div class="box"><h2>Campaigns and QR codes</h2>${barList(s.cmp, campaignLabels(g.data.restaurants))}<p class="growth-note">Make these links at the bottom of this page, or in Venues → Contact and links.</p></div>
            <div class="box"><h2>Language</h2>${barList(s.lang, LANG_LABELS)}</div>
            <div class="box"><h2>Device</h2>${barList(s.dev, DEV_LABELS)}<p class="growth-note">${num(s.appSessions)} visits from the home-screen app · ${num(s.ev.app_install || 0)} installs.</p></div>
            <div class="box"><h2>Top searches</h2>${barList(s.q, qLabels, 15)}</div>
            <div class="box"><h2>Searches with no result</h2>${barList(s.q0, qLabels, 15)}<p class="growth-note">What people want that Tawelty doesn't list yet: good leads for new restaurants.</p></div>
        </div>

        <div class="box"><h2>Booking times</h2><p>Bookings by the hour the table starts.</p>${hoursHtml(b)}</div>

        <div class="growth-grid">
            <div class="box"><h2>Booking habits</h2>
                <p class="growth-line">Average party (online): <strong>${b.partyN ? (b.partySum / b.partyN).toFixed(1) : '–'}</strong></p>
                <p class="growth-line">Typical booking made: <strong>${b.medianLead === null ? '–' : b.medianLead === 0 ? 'same day' : b.medianLead + ' day(s) ahead'}</strong> (median)</p>
                <p class="growth-line">Booked 2+ times in these dates: <strong>${num(b.multiInRange)}</strong> people</p>
                <p class="growth-line">Added by staff (phone, walk-in, waitlist): <strong>${num(b.staffAdded)}</strong> of ${num(b.total)}</p>
                <p class="growth-line">Requests that failed to send: <strong>${num(s.ev.booking_fail || 0)}</strong></p>
            </div>
            <div class="box"><h2>Waitlist, Join Us and guests' actions</h2>
                <p class="growth-line">Waitlist sign-ups: <strong>${num(wl.length)}</strong> (${num(wl.filter(w => w.contacted).length)} contacted, ${num(wlBooked)} turned into bookings)</p>
                <p class="growth-line">Restaurant Join Us requests: <strong>${num(joins.length)}</strong> (${num(s.ev.join_open || 0)} opened the form)</p>
                <p class="growth-line">My Bookings opened: <strong>${num(s.ev.view_manage || 0)}</strong> · reviews sent: <strong>${num(s.ev.review_done || 0)}</strong></p>
                <p class="growth-line">Taps on phone / map / menu: <strong>${num(s.ev.call_click || 0)} / ${num(s.ev.map_click || 0)} / ${num(s.ev.menu_open || 0)}</strong></p>
            </div>
        </div>`;
}

// ==========================================
// CONTROLS
// ==========================================
function setRange(kind) {
    const t = today();
    if (kind === 'month') { g.from = t.slice(0, 8) + '01'; g.to = t; }
    else if (kind === 'lastmonth') {
        const firstThis = t.slice(0, 8) + '01';
        const lastPrev = addDays(firstThis, -1);
        g.from = lastPrev.slice(0, 8) + '01'; g.to = lastPrev;
    } else if (kind === 'custom') {
        const f = $('growth-from').value, to = $('growth-to').value;
        if (!f || !to || f > to) return alert('Pick a start date before the end date.');
        if (daysBetween(f, to) > 366) return alert('Pick a range of one year or less.');
        g.from = f; g.to = to;
    } else { const n = Number(kind) || 30; g.from = addDays(t, -(n - 1)); g.to = t; }
    $('growth-from').value = g.from;
    $('growth-to').value = g.to;
    document.querySelectorAll('[data-action="growthRange"]').forEach(b => b.classList.toggle('active', b.dataset.range === kind));
    refresh(false);
}

async function refresh(reread = true) {
    if (g.busy) return;
    g.busy = true;
    const status = $('growth-status');
    try {
        status.textContent = 'Reading bookings…';
        if (reread || !g.data) g.data = await readAll();
        status.textContent = 'Reading visits…';
        const days = dayList(g.from, g.to);
        const perDay = await eventSummaries(g.from, g.to, (n) => { status.textContent = `Saving daily totals… ${n}`; });
        const ev = days.reduce((tot, d) => mergeInto(tot, perDay[d]), emptySummary());
        const b = bookingStats(g.data.reservations, g.from, g.to);
        g.last = { days, perDay, b };
        render(days, perDay, ev, b);
        // On a phone the chart scrolls sideways: start at the newest days.
        const chart = $('growth-body').querySelector('.g-cols');
        if (chart) chart.scrollLeft = chart.scrollWidth;
        status.textContent = `${g.from} to ${g.to} · read at ${new Date(Date.now() + 3 * 3600e3).toISOString().slice(11, 16)} Damascus time`;
    } catch (e) {
        console.error(e);
        status.textContent = (e.code === 'permission-denied'
            ? 'Firestore refused: publish the new firestore.rules (they add the events and stats_daily rules).'
            : e.message);
    } finally { g.busy = false; }
}

// Daily numbers as CSV (no names or phone numbers).
function exportDaily() {
    if (!g.last) return alert('Load the numbers first.');
    const { days, perDay, b } = g.last;
    const head = ['Date', 'Visits', 'Returning visits', 'Restaurant page views', 'Booking form opens', 'Times picked', 'Requests sent (counted)', 'Online requests made (bookings)', 'Seated visits', 'Searches', 'Sold-out checks'];
    const rows = days.map(d => {
        const s = perDay[d] || emptySummary();
        return [d, s.sessions, s.returning, s.ev.view_venue || 0, s.ev.booking_open || 0, s.ev.slot_pick || 0,
            s.ev.booking_done || 0, b.madeByDay[d] || 0, b.visitsByDay[d] || 0, s.ev.search || 0, s.ev.slots_full || 0].join(',');
    });
    const blob = new Blob(['\uFEFF' + [head.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `Tawelty_daily_${g.from}_${g.to}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
}

// Deletes raw visit steps older than KEEP_RAW_DAYS, after making sure each of
// those days has its saved summary. Bookings are never touched.
async function cleanupOldEvents() {
    const cutoff = addDays(today(), -KEEP_RAW_DAYS);
    if (!confirm(`Delete raw visit steps from before ${cutoff}?\n\nEach day's totals are saved first, so the Growth numbers stay the same. Bookings are not touched.`)) return;
    const btn = $('growth-cleanup');
    btn.disabled = true;
    let removed = 0;
    try {
        for (let round = 0; round < 200; round++) {
            const snap = await getDocs(query(collection(db, 'events'), where('day', '<', cutoff), orderBy('day'), limit(400)));
            if (snap.empty) break;
            const days = [...new Set(snap.docs.map(d => d.data().day))];
            const first = days[0], last = days[days.length - 1];
            await eventSummaries(first, last);   // saves any missing summaries
            const batch = writeBatch(db);
            snap.docs.forEach(d => batch.delete(d.ref));
            await batch.commit();
            removed += snap.size;
            btn.textContent = `${removed} deleted…`;
        }
        alert(`Done: ${removed} old visit steps deleted. Daily totals kept.`);
    } catch (e) {
        console.error(e);
        alert('Error: ' + e.message);
    } finally {
        btn.disabled = false;
        btn.textContent = `Delete visit records older than ${KEEP_RAW_DAYS} days`;
    }
}

let started = false;
export function openGrowth() {
    if (!started) { started = true; setRange('30'); }
    else refresh(false);
}

bindActions({
    growthRange: (el) => setRange(el.dataset.range),
    growthRefresh: () => refresh(true),
    growthExport: exportDaily,
    growthCleanup: cleanupOldEvents,
});
