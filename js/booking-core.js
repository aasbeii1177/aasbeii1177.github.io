// Booking rules shared by the public site and the staff portal.
//
// Why "slots"? The public site must not read the reservations collection, because
// it holds diners' names and phone numbers. Every reservation therefore has a
// twin document in the public "slots" collection with only what availability
// needs: restaurant, date, time, length, party size and status. The public page
// reads slots; only staff and the admin read reservations.
import { sha256Hex } from './utils.js';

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
    return {
        capacity,
        tables,
        onlineTables: num(r.onlineTables, tables),
        duration: num(r.duration, 3),
        open,
        // Closing at midnight can be saved as 0 or 24.
        close: closeRaw === 0 ? 24 : closeRaw,
        // Optional "last seating" hour (e.g. 21.5 = 9:30 PM). Without it the last
        // start is closing time minus one hour, so no sitting runs past closing.
        lastSeating: r.lastSeating === undefined || r.lastSeating === '' ? null : num(r.lastSeating, null),
        maxParty: Math.max(1, Math.min(num(r.maxParty, 20), capacity)),
        venueType: r.venueType || 'restaurant',
    };
}

// Works out every bookable time for one day.
// holds: slot documents for that restaurant and date.
// Returns [{ time, state, hours }] where state is 'ok', 'short' (only a shorter
// sitting fits), 'full' (waitlist), 'past' or 'blocked' (staff blocked it).
export function computeTimeGrid({ settings, groupSize, holds, blocked = [], isToday = false, nowMinutes = 0 }) {
    const guestMap = new Array(48).fill(0);
    const tableMap = new Array(48).fill(0);
    holds.filter(isHolding).forEach(h => {
        const start = timeToIndex(h.time);
        const len = Math.round((Number(h.duration) || 3) * 2);
        const guests = parseInt(h.persons, 10) || 0;
        for (let i = 0; i < len && start + i < 48; i++) {
            guestMap[start + i] += guests;
            tableMap[start + i] += Math.ceil(guests / 4);
        }
    });

    const fits = (start, len) => {
        const tablesNeeded = Math.ceil(groupSize / 4);
        for (let i = 0; i < len && start + i < 48; i++) {
            if (guestMap[start + i] + groupSize > settings.capacity) return false;
            if (tableMap[start + i] + tablesNeeded > settings.onlineTables) return false;
        }
        return true;
    };

    const startIdx = Math.round(settings.open * 2);
    const endIdx = Math.min(48, Math.round(settings.close * 2));
    const full = Math.round(settings.duration * 2);
    const shorter = Math.max(2, Math.round((settings.duration - 1) * 2));
    const shortest = 2; // one hour
    const lastIdx = settings.lastSeating !== null && settings.lastSeating !== undefined
        ? Math.min(Math.round(settings.lastSeating * 2), endIdx - shortest)
        : endIdx - shortest;
    const nowIdx = Math.floor(nowMinutes / 30);

    const out = [];
    for (let idx = startIdx; idx <= lastIdx; idx++) {
        const time = indexToTime(idx);
        const untilClose = endIdx - idx;               // half-hours left before closing
        const normal = Math.min(full, untilClose);      // the sitting can't run past closing
        if (isToday && idx <= nowIdx) { out.push({ time, state: 'past' }); continue; }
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
