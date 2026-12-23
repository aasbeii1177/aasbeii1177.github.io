// Booking rules shared by the public site and the staff portal.
//
// Why "slots"? The public site must not read the reservations collection, because
// it holds diners' names and phone numbers. Every reservation therefore has a
// twin document in the public "slots" collection with only what availability
// needs: restaurant, date, time, length, party size and status. The public page
// reads slots; only staff and the admin read reservations.
import { sha256Hex, formatDate } from './utils.js';
import { damascusDateStr, damascusMinutes, dateFromStr, addDays } from './time.js';

// The slot id is a one-way hash of the reservation id, so a slot can't be used
// to find (or open) the private reservation behind it.
export const slotIdFor = (reservationId) => sha256Hex('tawelty-slot:' + reservationId);

// What a reservation's public twin looks like.
export function slotDataFrom(res) {
    const data = {
        restaurant: String(res.restaurant || ''),
        date: String(res.date || ''),
        time: String(res.time || ''),
        duration: Number(res.duration) || 3,
        persons: parseInt(res.persons, 10) || 1,
        status: String(res.status || 'Pending'),
        archived: res.archived === true,
    };
    if (res.matchId) data.matchId = String(res.matchId);
    return data;
}

// A booking still holding seats (same test the old code used on reservations).
export const isHolding = (s) => s.status !== 'Declined' && s.status !== 'Cancelled' && !s.archived;

// Time strings are "H:MM" ("9:00", "20:30"), the format the data already uses.
export const timeToIndex = (timeStr) => {
    const [h, m] = String(timeStr).split(':').map(Number);
    return (h * 2) + (m >= 30 ? 1 : 0);
};
export const indexToTime = (idx) => `${Math.floor(idx / 2)}:${idx % 2 === 0 ? '00' : '30'}`;
export const hoursToTime = (hours) => indexToTime(Math.round(hours * 2));

// Restaurant settings with the same defaults the site has always used.
export function venueSettings(r) {
    const num = (v, d) => (v === undefined || v === null || v === '' || isNaN(Number(v))) ? d : Number(v);
    const capacity = num(r.capacity, 20);
    const tables = num(r.tables, 10);
    const closeRaw = num(r.closeTime, 22);
    const open = num(r.openTime, 12);
    // Closing after midnight is saved as 24 + the hour (2 AM = 26). A closing hour
    // that isn't after the opening hour (0, 2, …) means the next morning too.
    let close = closeRaw;
    if (close <= open) close += 24;
    close = Math.min(close, open + 24);
    // How long before closing the last online booking starts. 0 = at closing time.
    // Older venues may still have a clock time in lastSeating instead.
    let lastBefore = num(r.lastBefore, null);
    if (lastBefore === null) {
        let last = num(r.lastSeating, null);
        if (last !== null && last < open) last += 24;
        lastBefore = last === null ? 0 : close - last;
    }
    return {
        capacity,
        tables,
        onlineTables: num(r.onlineTables, tables),
        duration: num(r.duration, 3),
        open,
        close,
        lastBefore: Math.max(0, Math.min(lastBefore, close - open)),
        maxParty: Math.max(1, Math.min(num(r.maxParty, 20), capacity)),
        venueType: r.venueType || 'restaurant',
    };
}

// ── NIGHTS THAT RUN PAST MIDNIGHT ──
// A booking is saved with its true calendar date and time: 1:00 AM on Saturday is
// saved as Saturday "1:00". On screen it belongs to Friday's opening hours, where
// it is written as Friday "25:00", so a night stays together and sorts in order.
const minutesOf = (time) => { const [h, m] = String(time).split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const clock = (min) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;

// Friday "25:00" → { date: Saturday, time: "1:00" }. Earlier times are unchanged.
export function realSlot(date, time) {
    const m = minutesOf(time);
    return m >= 1440 ? { date: addDays(date, 1), time: clock(m - 1440) } : { date, time };
}
// Minutes after midnight that still count as the night before. Staff get an extra
// hour after closing (grace) to clear the last tables.
const lateMinutes = (s, grace) => (s.close >= 24 ? Math.min(s.close - 24 + grace, s.open) * 60 : 0);
// Saturday "1:00" → { date: Friday, time: "25:00" } when the venue is open that late.
export function nightOf(date, time, settings) {
    const m = minutesOf(time);
    return m < lateMinutes(settings, 1) ? { date: addDays(date, -1), time: clock(m + 1440) } : { date, time };
}
// The night in progress, and the minutes since its midnight (1 AM = 1500).
export function currentNight(settings, grace = 0) {
    const date = damascusDateStr(), m = damascusMinutes();
    return m < lateMinutes(settings, grace) ? { date: addDays(date, -1), minutes: m + 1440 } : { date, minutes: m };
}
// "early Saturday" for a time after midnight, otherwise nothing.
export function nightNote(date, time, lang) {
    if (minutesOf(time) < 1440) return '';
    const day = formatDate(addDays(date, 1), lang, { weekday: 'long' });
    return lang === 'ar' ? ` (فجر ${day})` : ` (early ${day})`;
}
// The bookings that matter for one night: that day's, and the next day's early hours.
export const holdsForNight = (sameDay, nextDay) => [
    ...sameDay, ...nextDay.map(h => ({ ...h, time: clock(minutesOf(h.time) + 1440) })),
];

// Works out every bookable time for one day, from opening to closing (or to the
// restaurant's last booking). Times after midnight continue as "24:00", "24:30", …
// holds: slot documents for that restaurant and night (see holdsForNight).
// Returns [{ time, state, hours }] where state is 'ok', 'short' (only a shorter
// sitting fits), 'full' (waitlist), 'past' or 'blocked' (staff blocked it).
const GRID = 120;   // half-hours: two days and a bit
export function computeTimeGrid({ settings, groupSize, holds, blocked = [], date }) {
    const guestMap = new Array(GRID).fill(0);
    const tableMap = new Array(GRID).fill(0);
    holds.filter(isHolding).forEach(h => {
        const start = timeToIndex(h.time);
        const len = Math.round((Number(h.duration) || 3) * 2);
        const guests = parseInt(h.persons, 10) || 0;
        for (let i = 0; i < len && start + i < GRID; i++) {
            guestMap[start + i] += guests;
            tableMap[start + i] += Math.ceil(guests / 4);
        }
    });

    const fits = (start, len) => {
        const tablesNeeded = Math.ceil(groupSize / 4);
        for (let i = 0; i < len && start + i < GRID; i++) {
            if (guestMap[start + i] + groupSize > settings.capacity) return false;
            if (tableMap[start + i] + tablesNeeded > settings.onlineTables) return false;
        }
        return true;
    };

    const startIdx = Math.round(settings.open * 2);
    const endIdx = Math.round(settings.close * 2);
    const full = Math.round(settings.duration * 2);
    const shorter = Math.max(2, Math.round((settings.duration - 1) * 2));
    const shortest = 2; // one hour
    // A venue open around the clock stops half an hour before the next day starts.
    const lastIdx = Math.min(endIdx - Math.round(settings.lastBefore * 2), startIdx + 47);
    const daysGone = Math.round((dateFromStr(damascusDateStr()) - dateFromStr(date)) / 86400000);
    const nowIdx = Math.floor((daysGone * 1440 + damascusMinutes()) / 30);

    const out = [];
    for (let idx = startIdx; idx <= lastIdx; idx++) {
        const time = indexToTime(idx);
        const untilClose = endIdx - idx;               // half-hours left before closing
        // The sitting ends at closing time, but a late booking still gets an hour.
        const normal = Math.max(shortest, Math.min(full, untilClose));
        if (idx <= nowIdx) { out.push({ time, state: 'past' }); continue; }
        if (blocked.includes(time)) { out.push({ time, state: 'blocked' }); continue; }
        // Try the normal sitting first, then shorter ones that still fit.
        const options = [...new Set([normal, Math.min(shorter, normal), Math.min(shortest, normal)])];
        const len = options.find(l => fits(idx, l));
        if (len !== undefined) { out.push({ time, state: len === normal ? 'ok' : 'short', hours: len / 2 }); continue; }
        out.push({ time, state: 'full', hours: settings.duration });
    }
    return out;
}

// Seats already taken per fan-zone match, from the slot documents.
export function seatsByMatch(holds) {
    const taken = {};
    holds.forEach(h => {
        if (h.matchId && !h.archived && (h.status === 'Pending' || h.status === 'Accepted' || h.status === 'Seated')) {
            taken[h.matchId] = (taken[h.matchId] || 0) + (parseInt(h.persons, 10) || 1);
        }
    });
    return taken;
}
