// Tawelty visit counting: privacy-friendly, no cookies, no extra service.
//
// Each step a visitor takes (opened a restaurant, picked a time, sent a booking…)
// is saved as one small anonymous record in the Firestore "events" collection.
// Only the admin can read them (see _firebase/firestore.rules), and the admin's
// Growth tab turns them into daily numbers.
//
// What a record holds: the step name, the Damascus date, the page language,
// where the visit came from (direct / search / social / WhatsApp / campaign),
// phone or computer, and for some steps the restaurant name, party size or
// search words. Never a name, phone number, booking code, IP address or any ID
// that follows a person. Nothing is shared with advertisers.
//
// To switch counting off, set TRACKING_ON to false and upload this file.
// Browsers that ask not to be tracked (Global Privacy Control or Do Not Track)
// are never counted.
import { db } from './fb-app.js';
import { collection, addDoc, serverTimestamp } from './fb-firestore.js';
import { damascusDateStr, addDays } from './time.js';

export const TRACKING_ON = true;

// Must match the list in firestore.rules (match /events).
export const EVENTS = [
    'view_home', 'view_venue', 'view_manage',
    'search', 'filter',
    'booking_open', 'slots_check', 'slots_full', 'slot_pick',
    'booking_done', 'booking_fail',
    'waitlist_open', 'waitlist_done',
    'cancel_done', 'review_done',
    'join_open', 'join_done',
    'call_click', 'map_click', 'menu_open', 'link_copy', 'app_install',
];

const MAX_PER_TAB = 40;            // a runaway loop can't write more than this
const SESSION_KEY = 'tw_track';    // sessionStorage: this tab's visit (gone when the tab closes)
const LAST_DAY_KEY = 'tw_last_day'; // localStorage: the last day this browser visited (a date, not an ID)

const LANG = document.documentElement.lang === 'ar' ? 'ar' : 'en';

function privacyOptOut() {
    try {
        return navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1';
    } catch { return false; }
}

const enabled = TRACKING_ON && !privacyOptOut() && !/^(localhost|127\.)/.test(location.hostname);

// ── Where did this visit come from? ──
const SEARCH_HOSTS = /(^|\.)(google|bing|yahoo|yandex|duckduckgo|baidu|ecosia|qwant)\./i;
const SOCIAL_HOSTS = /(^|\.)(facebook|fb|instagram|t|x|twitter|tiktok|linkedin|snapchat|youtube|telegram|reddit|pinterest|threads)\.(com|me|co|net|org)$|^lm\.facebook\.com$|^l\.instagram\.com$/i;
const WHATSAPP_HOSTS = /(^|\.)(whatsapp\.com|wa\.me|whatsapp\.net)$|^l\.wl\.co$/i;

const cleanTag = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);

function findSource() {
    const params = new URLSearchParams(location.search);
    // ?src=qr_askim or ?utm_source=instagram&utm_campaign=ramadan → a named campaign
    const campaign = cleanTag(params.get('src') || [params.get('utm_source'), params.get('utm_campaign')].filter(Boolean).join('_'));
    if (campaign) return { src: 'campaign', cmp: campaign };
    // Links to one booking (?booking=…) are sent to guests on WhatsApp by the restaurant.
    if (params.has('booking')) return { src: 'whatsapp' };
    let host = '';
    try { host = document.referrer ? new URL(document.referrer).hostname : ''; } catch { host = ''; }
    if (!host) return { src: 'direct' };
    if (host === location.hostname) return { src: 'direct' };
    if (WHATSAPP_HOSTS.test(host)) return { src: 'whatsapp' };
    if (SEARCH_HOSTS.test(host)) return { src: 'search' };
    if (SOCIAL_HOSTS.test(host)) return { src: 'social' };
    return { src: 'other' };
}

// Read once, straight away: opening a restaurant from a link clears the address.
const SOURCE = findSource();

const device = () => {
    try {
        const coarse = matchMedia('(pointer: coarse)').matches;
        return coarse && Math.min(screen.width, screen.height) < 600 ? 'mobile' : coarse ? 'tablet' : 'desktop';
    } catch { return 'desktop'; }
};

const installed = () => {
    try { return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; }
    catch { return false; }
};

// This tab's visit: started once, then reused for every step.
function session() {
    let s = null;
    try { s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch { s = null; }
    if (!s || typeof s !== 'object') {
        const today = damascusDateStr();
        let last = '';
        try { last = localStorage.getItem(LAST_DAY_KEY) || ''; } catch { last = ''; }
        s = { ...SOURCE, ret: /^\d{4}-\d{2}-\d{2}$/.test(last) && last < today, sent: 0, once: [], fresh: true };
        try { localStorage.setItem(LAST_DAY_KEY, today); } catch { /* private mode */ }
    }
    return s;
}
function saveSession(s) {
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ ...s, once: s.once.slice(-80) })); } catch { /* private mode */ }
}

const int = (v, min, max) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : undefined;
};

// Search words: lower case, letters/digits/spaces only, short. Six or more digits
// in a row (with or without spaces) could be a phone number, so they are dropped.
export const cleanQuery = (q) => String(q || '').toLowerCase()
    .replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').replace(/(?:\p{Nd} ?){6,}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);

/**
 * Count one step.
 *   track('view_venue', { venue: 'Askim' })
 *   track('booking_done', { venue, persons: 4, date: '2026-12-31' })
 * Options: venue, persons, date (the booking date, saved as days ahead), query,
 * results (number of results), once (count this step
 * only once per tab, e.g. one view per restaurant per visit).
 * Never throws and never waits: counting must not slow down or break a booking.
 */
export function track(event, opts = {}) {
    if (!enabled || !EVENTS.includes(event)) return;
    try {
        const s = session();
        if (s.sent >= MAX_PER_TAB) return;
        const onceKey = opts.once ? `${event}|${opts.venue || ''}|${opts.query || ''}` : '';
        if (onceKey && s.once.includes(onceKey)) return;

        const today = damascusDateStr();
        const rec = {
            e: event,
            day: today,
            lang: LANG,
            src: s.src,
            dev: device(),
            ns: s.fresh === true,   // first step of this visit
            ret: s.ret === true,    // this browser visited on an earlier day
            pwa: installed(),
            createdAt: serverTimestamp(),
        };
        if (s.cmp) rec.cmp = s.cmp;
        if (opts.venue) rec.v = String(opts.venue).slice(0, 100);
        const ps = int(opts.persons, 1, 50);
        if (ps !== undefined) rec.ps = ps;
        if (opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
            // Days between today and the booking date (both Damascus dates).
            const days = Math.round((Date.parse(opts.date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
            const lt = int(days, 0, 400);
            if (lt !== undefined) rec.lt = lt;
        }
        const q = cleanQuery(opts.query);
        if (q) rec.q = q;
        const n = int(opts.results, 0, 999);
        if (n !== undefined) rec.n = n;

        s.fresh = false;
        s.sent += 1;
        if (onceKey) s.once.push(onceKey);
        saveSession(s);

        addDoc(collection(db, 'events'), rec).catch(() => { /* counting is best-effort */ });
    } catch { /* never break the page */ }
}

// Days helper for the admin (kept here so both sides use Damascus dates).
export const daysBack = (n) => addDays(damascusDateStr(), -n);
