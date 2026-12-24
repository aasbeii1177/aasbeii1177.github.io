// The work behind index.js, kept apart so it can be tested without Firebase.
const REPEAT_AFTER = [0, 60, 180];   // seconds after the request
const CHECK_EVERY = 15;              // how often to look whether it was answered
const TEST_DELAY = 8000;             // time to lock the phone before the test arrives

const pad = (n) => String(n).padStart(2, '0');
// Damascus is UTC+3 all year.
const damascusDay = (ms) => { const d = new Date(ms + 3 * 3600000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };

function timeText(time, lang) {
    const [h, m] = String(time).split(':').map(Number);
    return `${h % 12 || 12}:${pad(m || 0)} ${lang === 'ar' ? (h >= 12 ? 'م' : 'ص') : (h >= 12 ? 'PM' : 'AM')}`;
}
function dayText(date, lang, nowMs) {
    if (date === damascusDay(nowMs)) return lang === 'ar' ? 'اليوم' : 'Today';
    return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SY-u-nu-latn' : 'en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
        .format(new Date(`${date}T12:00:00Z`));
}
function guestsText(n, lang) {
    if (lang !== 'ar') return n === 1 ? '1 guest' : `${n} guests`;
    if (n === 1) return 'ضيف واحد';
    if (n === 2) return 'ضيفان';
    return n <= 10 ? `${n} ضيوف` : `${n} ضيفاً`;
}

// What the phone shows. No phone number: a locked screen can be read by anyone.
function message(id, b, lang, nowMs, repeat) {
    const ar = lang === 'ar', sep = ar ? '، ' : ', ';
    const title = ar ? (repeat ? 'طلب ما زال بانتظار الرد' : 'طلب حجز جديد') : (repeat ? 'Request still waiting' : 'New booking request');
    const body = [String(b.name || '').slice(0, 60), guestsText(Number(b.persons) || 1, lang), dayText(b.date, lang, nowMs), timeText(b.time, lang)].filter(Boolean).join(sep);
    return { type: 'booking', id: String(id), title, body, lang: ar ? 'ar' : 'en' };
}

// Devices of the people who can sign in for this restaurant right now. Someone whose
// login was removed by the admin stops getting notifications at once.
async function devicesFor(restaurant, db) {
    const managers = await db.collection('managers').where('restaurant', '==', restaurant).get();
    const emails = managers.docs.map(d => d.id);
    const out = [];
    for (let i = 0; i < emails.length; i += 30) {
        const snap = await db.collection('staff_devices').where('email', 'in', emails.slice(i, i + 30)).get();
        snap.docs.forEach(d => out.push({ ref: d.ref, ...d.data() }));
    }
    return out;
}

const GONE = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'];
async function send(devices, data, { messaging }) {
    const list = devices.filter(d => d.token);
    for (let i = 0; i < list.length; i += 500) {
        const part = list.slice(i, i + 500);
        const res = await messaging.sendEachForMulticast({
            tokens: part.map(d => d.token), data,
            webpush: { headers: { Urgency: 'high', TTL: '900' } },
        });
        // Forget devices that uninstalled the app or switched notifications off.
        await Promise.all(res.responses.map((r, n) => {
            if (r.success) return null;
            const code = r.error && r.error.code;
            if (GONE.includes(code)) return part[n].ref ? part[n].ref.delete() : null;
            console.error('Not sent', code, r.error && r.error.message);
            return null;
        }));
    }
}

async function alertStaff(id, booking, deps) {
    const { db, wait, now } = deps;
    // Only requests from guests: bookings added by staff arrive already accepted.
    if (booking.status !== 'Pending' || booking.archived || booking.source) return 0;
    let elapsed = 0, sent = 0;
    for (const at of REPEAT_AFTER) {
        while (elapsed < at) {
            const step = Math.min(CHECK_EVERY, at - elapsed);
            await wait(step * 1000);
            elapsed += step;
            const snap = await db.collection('reservations').doc(id).get();
            const b = snap.exists ? snap.data() : null;
            if (!b || b.archived || b.status !== 'Pending') return sent;
        }
        const devices = await devicesFor(booking.restaurant, db);
        if (!devices.length) return sent;
        for (const lang of ['en', 'ar']) {
            const group = devices.filter(d => (d.lang === 'ar' ? 'ar' : 'en') === lang);
            if (group.length) await send(group, message(id, booking, lang, now(), sent > 0), deps);
        }
        sent++;
    }
    return sent;
}

const millis = (t) => (t && t.toMillis ? t.toMillis() : 0);
async function testDevice(before, after, deps) {
    if (!after || !after.token || !after.testAt || millis(after.testAt) === millis(before && before.testAt)) return false;
    await deps.wait(TEST_DELAY);
    const ar = after.lang === 'ar';
    await send([after], {
        type: 'test', id: 'test', lang: ar ? 'ar' : 'en',
        title: ar ? 'طاولتي تعمل على هذا الجهاز' : 'Tawelty works on this device',
        body: ar ? 'ستصلك الطلبات الجديدة هكذا، حتى والهاتف مقفل.' : 'New requests will arrive like this, even when the phone is locked.',
    }, deps);
    return true;
}

module.exports = { alertStaff, testDevice, message, devicesFor };
