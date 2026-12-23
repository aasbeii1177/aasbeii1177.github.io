// Small helpers shared by every Tawelty page.

// Escape text before it goes into HTML. Use it for EVERY value that comes from
// Firestore or from a form (names, reviews, notes, restaurant fields).
export const esc = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');

// Only let web, blob and image-data addresses through, with the characters that
// could break out of an attribute or a CSS url('…') percent-encoded.
export const safeUrl = (url, fallback = '') => {
    const u = String(url ?? '').trim();
    if (!u) return fallback;
    const ok = /^https?:\/\//i.test(u) || /^data:image\//i.test(u) || /^blob:/i.test(u) || /^(\.{0,2}\/)?[\w\-./]+$/.test(u);
    if (!ok || /^javascript:/i.test(u)) return fallback;
    return u.replace(/["'()\\\s<>]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
};

// CSS background-image value for an image address (already made safe).
export const bgUrl = (url, fallback) => `url('${safeUrl(url, fallback)}')`;

export const PLACEHOLDER_IMG = new URL('../img/placeholder.svg', import.meta.url).href;

// SHA-256 of a text, as 64 lowercase hex characters.
export async function sha256Hex(text) {
    const bytes = new TextEncoder().encode(String(text));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ── PHONE NUMBERS ──
// Stored as digits only, country code first, no leading zeros: 963912345678.
export const digitsOnly = (s) => String(s ?? '').replace(/\D/g, '');

// Checks a number typed into a booking form. Syrian mobiles are 9 digits after
// +963 and start with 9 (a leading 0 is allowed and dropped).
export function checkPhone(countryCode, localNumber) {
    const code = digitsOnly(countryCode);
    const local = digitsOnly(localNumber).replace(/^0+/, '');
    if (!local) return { ok: false, reason: 'empty' };
    if (code === '963') {
        if (!/^9\d{8}$/.test(local)) return { ok: false, reason: 'syria' };
    } else if (local.length < 6 || local.length > 12) {
        return { ok: false, reason: 'length' };
    }
    return { ok: true, full: code + local };
}

// wa.me link for a stored number. Old numbers saved as 09… become 9639…
export function waLink(phone, message) {
    let clean = digitsOnly(phone);
    if (clean.startsWith('0')) clean = '963' + clean.substring(1);
    return `https://wa.me/${clean}?text=${encodeURIComponent(message)}`;
}

// ── TIMES AND DATES ──
const PERIOD = { en: ['AM', 'PM'], ar: ['ص', 'م'] };

// "13:30" or 13.5 or 13 → "1:30 PM" / "1:30 م"
export function formatTime12(time, lang = 'en') {
    let h, m;
    if (typeof time === 'number') { h = Math.floor(time); m = Math.round((time - h) * 60); }
    else { [h, m] = String(time).split(':').map(Number); m = m || 0; }
    h = h % 24;
    const p = (PERIOD[lang] || PERIOD.en)[h >= 12 ? 1 : 0];
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${p}`;
}

const LOCALE = { en: 'en-GB', ar: 'ar-SY-u-nu-latn' };
// Formats a "YYYY-MM-DD" date without the browser's time zone moving the day.
export function formatDate(dateStr, lang = 'en', opts = { weekday: 'short', day: 'numeric', month: 'short' }) {
    if (!dateStr) return '';
    const d = new Date(String(dateStr).slice(0, 10) + 'T12:00:00Z');
    if (isNaN(d)) return String(dateStr);
    return d.toLocaleDateString(LOCALE[lang] || 'en-GB', { ...opts, timeZone: 'UTC' });
}

// ── EVENTS ──
// Buttons carry data-action="name" (plus data-* arguments) instead of onclick="…",
// so the page needs no inline script and the Content-Security-Policy can block
// injected code. One listener per event type handles every element.
export function bindActions(handlers, root = document) {
    const run = (attr) => (e) => {
        const el = e.target.closest(`[${attr}]`);
        if (!el || !root.contains(el)) return;
        const fn = handlers[el.getAttribute(attr)];
        if (!fn) return;
        if (attr === 'data-action' && (el.tagName === 'A' && el.getAttribute('href') === '#')) e.preventDefault();
        fn(el, e);
    };
    root.addEventListener('click', run('data-action'));
    root.addEventListener('change', run('data-change'));
    root.addEventListener('input', run('data-input'));
    root.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') run('data-enter')(e);
    });
}

export const $ = (id) => document.getElementById(id);

export const show = (el, visible = true, display = '') => {
    const node = typeof el === 'string' ? $(el) : el;
    if (node) node.style.display = visible ? display : 'none';
};
