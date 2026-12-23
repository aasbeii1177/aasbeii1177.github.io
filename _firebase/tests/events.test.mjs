// Needs: npm i firebase-tools @firebase/rules-unit-testing firebase. Env: RULES_FILE, TRACK_FILE (js/track.js), TRACK_RECORDS (optional sample records).
// Rules tests for the visit counting (events, stats_daily) plus a few checks that
// the existing booking rules still behave. Run with:
//   npx firebase emulators:exec --only firestore --project demo-tawelty "node --test events.test.mjs"
import { test, before, after, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import {
    doc, setDoc, getDoc, getDocs, addDoc, updateDoc, deleteDoc, collection, query, where,
    serverTimestamp, Timestamp, writeBatch
} from 'firebase/firestore';
import { createHash } from 'node:crypto';

const RULES = process.env.RULES_FILE;
let env;
const damascusDay = (offsetDays = 0) =>
    new Date(Date.now() + 3 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);

const base = () => ({
    e: 'view_home', day: damascusDay(), lang: 'en', src: 'direct', dev: 'mobile',
    ns: true, ret: false, pwa: false, createdAt: serverTimestamp(),
});

const anon = () => env.unauthenticatedContext().firestore();
const admin = () => env.authenticatedContext('admin', { email: 'admin@tawelty.com' }).firestore();
const staff = () => env.authenticatedContext('staff1', { email: 'askim@tawelty.com' }).firestore();

before(async () => {
    env = await initializeTestEnvironment({
        projectId: 'demo-tawelty',
        firestore: { rules: readFileSync(RULES, 'utf8') },
    });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, 'managers', 'askim@tawelty.com'), { restaurant: 'Askim' });
        await setDoc(doc(db, 'events', 'seed'), { ...base(), createdAt: Timestamp.now() });
        await setDoc(doc(db, 'stats_daily', '2026-12-01'), { day: '2026-12-01', total: 3 });
        await setDoc(doc(db, 'reservations', 'AAAAAAAAAAAAAAAAAAAA'), {
            restaurant: 'Askim', name: 'Test Guest', phone: '963900000000', date: damascusDay(2), time: '20:00',
            persons: 2, duration: 2, status: 'Pending', createdAt: Timestamp.now(),
        });
    });
});

// ── events: create ──
test('anyone can add a plain step record', async () => {
    await assertSucceeds(addDoc(collection(anon(), 'events'), base()));
});
test('a step record with every optional field', async () => {
    await assertSucceeds(addDoc(collection(anon(), 'events'), {
        ...base(), e: 'booking_done', src: 'campaign', cmp: 'qr_askim', v: 'Askim', ps: 4, lt: 3,
        q: 'شاورما', n: 0, lang: 'ar', dev: 'desktop', ret: true, pwa: true, ns: false,
    }));
});
test('every step name in js/track.js is accepted', async () => {
    const src = readFileSync(process.env.TRACK_FILE, 'utf8');
    const list = JSON.parse(src.match(/export const EVENTS = (\[[\s\S]*?\]);/)[1].replace(/'/g, '"').replace(/,\s*\]/, ']'));
    for (const e of list) await assertSucceeds(addDoc(collection(anon(), 'events'), { ...base(), e }));
});
test('signed-in staff can add a step record too', async () => {
    await assertSucceeds(addDoc(collection(staff(), 'events'), base()));
});
const refused = {
    'unknown step name': { e: 'hack' },
    'extra field (phone)': { phone: '963900000000' },
    'extra field (name)': { name: 'Someone' },
    'client clock instead of server time': { createdAt: Timestamp.now() },
    'day three days old': { day: damascusDay(-3) },
    'day two days ahead': { day: damascusDay(2) },
    'day not a date': { day: '23/12/2026' },
    'unknown source': { src: 'adnetwork' },
    'unknown language': { lang: 'fr' },
    'unknown device': { dev: 'tv' },
    'ns not true/false': { ns: 'yes' },
    'party size 0': { ps: 0 },
    'party size 51': { ps: 51 },
    'party size as text': { ps: '4' },
    'lead time 401 days': { lt: 401 },
    'search words too long': { q: 'x'.repeat(41) },
    'empty search words': { q: '' },
    'campaign tag with capitals': { cmp: 'QR Askim' },
    'restaurant name too long': { v: 'x'.repeat(101) },
    'results count 1000': { n: 1000 },
    'fan-zone match field (removed)': { m: 'match123' },
    'fan-zone match step (removed)': { e: 'match_pick' },
};
for (const [name, change] of Object.entries(refused)) {
    test(`refused: ${name}`, async () => {
        await assertFails(addDoc(collection(anon(), 'events'), { ...base(), ...change }));
    });
}
test('refused: a required field missing', async () => {
    const d = base(); delete d.src;
    await assertFails(addDoc(collection(anon(), 'events'), d));
});

// ── events: read, change, delete ──
test('the public cannot read one step record', async () => {
    await assertFails(getDoc(doc(anon(), 'events', 'seed')));
});
test('the public cannot list step records', async () => {
    await assertFails(getDocs(collection(anon(), 'events')));
});
test('staff cannot read step records', async () => {
    await assertFails(getDocs(collection(staff(), 'events')));
});
test('the public cannot change or delete a step record', async () => {
    await assertFails(updateDoc(doc(anon(), 'events', 'seed'), { e: 'view_venue' }));
    await assertFails(deleteDoc(doc(anon(), 'events', 'seed')));
});
test('staff cannot delete a step record', async () => {
    await assertFails(deleteDoc(doc(staff(), 'events', 'seed')));
});
test('admin lists one day of step records', async () => {
    await assertSucceeds(getDocs(query(collection(admin(), 'events'), where('day', '==', damascusDay()))));
});
test('admin deletes old step records', async () => {
    await assertSucceeds(deleteDoc(doc(admin(), 'events', 'seed')));
});
test('admin cannot change a step record', async () => {
    await assertFails(updateDoc(doc(admin(), 'events', 'seed'), { e: 'view_venue' }));
});

// ── stats_daily ──
test('the public cannot read daily totals', async () => {
    await assertFails(getDoc(doc(anon(), 'stats_daily', '2026-12-01')));
    await assertFails(getDocs(collection(anon(), 'stats_daily')));
});
test('the public cannot write daily totals', async () => {
    await assertFails(setDoc(doc(anon(), 'stats_daily', '2026-12-02'), { total: 999 }));
});
test('staff cannot read or write daily totals', async () => {
    await assertFails(getDoc(doc(staff(), 'stats_daily', '2026-12-01')));
    await assertFails(setDoc(doc(staff(), 'stats_daily', '2026-12-02'), { total: 1 }));
});
test('admin reads and writes daily totals', async () => {
    await assertSucceeds(getDocs(collection(admin(), 'stats_daily')));
    await assertSucceeds(setDoc(doc(admin(), 'stats_daily', '2026-12-02'), { day: '2026-12-02', total: 5, venue: { 'Askim': { view_venue: 2 } } }));
});

// ── existing rules still hold ──
test('still: the public cannot list reservations', async () => {
    await assertFails(getDocs(collection(anon(), 'reservations')));
});
test('still: one booking opens with its code', async () => {
    await assertSucceeds(getDoc(doc(anon(), 'reservations', 'AAAAAAAAAAAAAAAAAAAA')));
});
test('still: admin lists every reservation (Growth tab needs this)', async () => {
    await assertSucceeds(getDocs(collection(admin(), 'reservations')));
});
test('still: the public reads restaurants, slots and reviews', async () => {
    await assertSucceeds(getDocs(collection(anon(), 'restaurants')));
    await assertSucceeds(getDocs(collection(anon(), 'slots')));
    await assertSucceeds(getDocs(collection(anon(), 'reviews')));
});
test('still: a guest booking with its matching slot goes through', async () => {
    const db = anon();
    const resRef = doc(collection(db, 'reservations'));
    const slotId = createHash('sha256').update('tawelty-slot:' + resRef.id).digest('hex');
    const core = { restaurant: 'Askim', date: damascusDay(3), time: '20:00', persons: 2, duration: 2 };
    const batch = writeBatch(db);
    batch.set(doc(db, 'slots', slotId), { ...core, status: 'Pending', archived: false, createdAt: serverTimestamp() });
    batch.set(resRef, { ...core, name: 'Guest', phone: '963933000000', status: 'Pending', lang: 'en', createdAt: serverTimestamp(), slotId });
    await assertSucceeds(batch.commit());
});
test('fan zone gone: a guest booking for a match is refused', async () => {
    const db = anon();
    const resRef = doc(collection(db, 'reservations'));
    const slotId = createHash('sha256').update('tawelty-slot:' + resRef.id).digest('hex');
    const core = { restaurant: 'A Fanzone', date: damascusDay(3), time: '20:00', persons: 2, duration: 3 };
    const batch = writeBatch(db);
    batch.set(doc(db, 'slots', slotId), { ...core, status: 'Pending', archived: false, matchId: 'm1', createdAt: serverTimestamp() });
    batch.set(resRef, { ...core, name: 'Guest', phone: '963933000000', status: 'Pending', createdAt: serverTimestamp(), slotId,
        matchId: 'm1', matchName: 'A vs B', venueType: 'fanzone' });
    await assertFails(batch.commit());
});
test('fan zone gone: nobody reads or writes match lists from the site', async () => {
    await assertFails(getDocs(collection(anon(), 'restaurants', 'r1', 'matches')));
    await assertFails(addDoc(collection(staff(), 'restaurants', 'r1', 'matches'), { team1: 'A' }));
});
test('fan zone gone: staff can still update an old fan-zone booking of theirs', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'reservations', 'BBBBBBBBBBBBBBBBBBBB'), {
            restaurant: 'Askim', name: 'Old', phone: '963900000001', date: '2026-07-01', time: '20:00', persons: 2, duration: 3,
            status: 'Accepted', matchId: 'm1', matchName: 'A vs B', venueType: 'fanzone', createdAt: Timestamp.now(),
        });
    });
    await assertSucceeds(updateDoc(doc(staff(), 'reservations', 'BBBBBBBBBBBBBBBBBBBB'), { status: 'Finished' }));
});
test('v8.1 kept: staff set their own last booking (0 to 23.5 hours before closing)', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'restaurants', 'r1'), { name: 'Askim', openTime: 12, closeTime: 26 });
    });
    await assertSucceeds(updateDoc(doc(staff(), 'restaurants', 'r1'), { lastBefore: 1 }));
    await assertFails(updateDoc(doc(staff(), 'restaurants', 'r1'), { lastBefore: 24 }));
    await assertFails(updateDoc(doc(staff(), 'restaurants', 'r1'), { closeTime: 28 }));
});
test('still: waitlist and Join Us stay write-only for the public', async () => {
    await assertFails(getDocs(collection(anon(), 'waitlist')));
    await assertFails(getDocs(collection(anon(), 'signup_requests')));
});

test('records made by js/track.js itself pass the rules', async () => {
    const recs = JSON.parse(readFileSync('process.env.TRACK_RECORDS', 'utf8'));
    for (const r of recs) await assertSucceeds(addDoc(collection(anon(), 'events'), { ...r, createdAt: serverTimestamp() }));
});
