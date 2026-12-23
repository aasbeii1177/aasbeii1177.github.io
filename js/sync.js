// Keeps the public "slots" (availability) and "reviews" collections in step with
// the private reservations. Runs in the staff portal (for its restaurant) and on
// the admin page ("Prepare availability", for every restaurant).
import { db } from './fb-app.js';
import { doc, writeBatch, serverTimestamp, getDocs, query, collection, where, Timestamp } from './fb-firestore.js';
import { slotIdFor, slotDataFrom } from './booking-core.js';
import { damascusDateStr, addDays } from './time.js';

// A short fingerprint of what the slot should say, stored on the reservation so
// unchanged bookings are skipped next time. (matchId is always empty now that fan
// zones are gone; it stays in the fingerprint so saved fingerprints still match.)
const signature = (slot) => [slot.restaurant, slot.date, slot.time, slot.duration, slot.persons, slot.status, slot.archived, slot.matchId || ''].join('|');

export const firstNameOf = (name) => String(name || '').trim().split(' ')[0];

// bookings: [{ id, data }] for reservations of one or more restaurants.
// Returns { slots, reviews } = how many were written.
export async function syncBookings(bookings, { fromDate = addDays(damascusDateStr(), -1) } = {}) {
    const ops = [];
    for (const { id, data: r } of bookings) {
        if (!r || !r.restaurant || !r.date || !r.time) continue;
        const slotId = r.slotId || await slotIdFor(id);

        // 1) Availability twin, for today and later (yesterday too, for late nights).
        if (r.date >= fromDate) {
            const slot = slotDataFrom(r);
            const sig = signature(slot);
            if (r.slotSig !== sig || r.slotId !== slotId) {
                ops.push((b) => {
                    b.set(doc(db, 'slots', slotId), slot, { merge: true });
                    b.update(doc(db, 'reservations', id), { slotId, slotSig: sig });
                });
            }
        } else if (!r.slotId && r.isReviewed && !r.reviewPublished) {
            // Older reviewed booking: it only needs its code before the review is published.
            ops.push((b) => b.update(doc(db, 'reservations', id), { slotId }));
        }

        // 2) Publish a guest's review (first name, rating, text) once the booking
        //    has its code saved. The rules check it matches the booking exactly.
        if (r.isReviewed && !r.reviewPublished && r.slotId) {
            const created = r.reviewDate instanceof Timestamp ? r.reviewDate
                : (typeof r.reviewDate === 'string' && !isNaN(Date.parse(r.reviewDate)) ? Timestamp.fromDate(new Date(r.reviewDate)) : null);
            ops.push((b) => {
                b.set(doc(db, 'reviewKeys', r.slotId), { reservationId: id });
                b.set(doc(db, 'reviews', r.slotId), {
                    restaurant: r.restaurant,
                    firstName: firstNameOf(r.name),
                    rating: r.rating,
                    text: r.reviewText || '',
                    createdAt: created || serverTimestamp(),
                });
                b.update(doc(db, 'reservations', id), { reviewPublished: true });
            });
        }
    }

    // Each booking is its own small batch, so one odd old record can't block the rest.
    let done = 0;
    for (const op of ops) {
        const b = writeBatch(db);
        op(b);
        try { await b.commit(); done++; } catch (e) { console.warn('Sync skipped one booking', e.code || e); }
    }
    return done;
}

// Removes availability holds that have no booking behind them (for example a
// half-finished booking), for one restaurant, from today for `days` days.
export async function clearOrphanSlots(restaurant, bookings, days = 14) {
    const known = new Set();
    for (const { id, data } of bookings) known.add(data.slotId || await slotIdFor(id));
    const today = damascusDateStr();
    const cutoff = Date.now() - 15 * 60 * 1000;
    let removed = 0;
    for (let i = 0; i <= days; i++) {
        const date = addDays(today, i);
        const snap = await getDocs(query(collection(db, 'slots'), where('restaurant', '==', restaurant), where('date', '==', date)));
        const b = writeBatch(db);
        let n = 0;
        snap.forEach(s => {
            const created = s.data().createdAt?.toMillis?.() || 0;
            if (!known.has(s.id) && created < cutoff) { b.delete(s.ref); n++; }
        });
        if (n) { await b.commit(); removed += n; }
    }
    return removed;
}
