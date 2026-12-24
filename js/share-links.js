// "Links and QR codes" in the admin page: pick where a link will be used, and get
// the link and its QR code with the tracking name (?src=…) already in it. Visits
// from it show in Growth under "Campaigns and QR codes".
import qrcode from './qrcode.js';
import { esc } from './utils.js';

const SITE = 'https://taweltysy.com/';
const PLACES = [
    ['qr', 'QR code on the tables'], ['qrdoor', 'QR code at the door'], ['qrprint', 'QR code on flyers or menus'],
    ['instagram', 'Instagram'], ['facebook', 'Facebook'], ['tiktok', 'TikTok'],
    ['whatsapp', 'WhatsApp'], ['googlemaps', 'Google Maps'],
];
// Only letters a–z, digits, _ and - are allowed (js/track.js and firestore.rules).
const slug = (s) => String(s || '').normalize('NFD').toLowerCase().replace(/[\s.]+/g, '_').replace(/[^a-z0-9_-]/g, '').replace(/_+/g, '_').replace(/^_|_$/g, '');
// "Naranj House" → naranj_house. A name with no English letters uses the venue's code.
const venueTag = (v) => (v ? slug(v.name) || `venue_${slug(v.id).slice(0, 8)}` : 'tawelty');
const makeTag = (place, v) => `${place}_${venueTag(v)}`.slice(0, 40).replace(/_$/, '');

// Readable names for Growth: qr_askim → "QR code on the tables, Askim".
export function campaignLabels(venues) {
    const out = {};
    [null, ...venues].forEach(v => PLACES.forEach(([p, label]) => { out[makeTag(p, v)] = `${label}, ${v ? v.name : 'Tawelty'}`; }));
    return out;
}

function drawQr(canvas, text, size) {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount(), margin = 4;
    const cell = Math.max(1, Math.floor(size / (n + margin * 2)));
    canvas.width = canvas.height = cell * (n + margin * 2);
    const c = canvas.getContext('2d');
    c.fillStyle = '#fff';
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.fillStyle = '#1C1917';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) c.fillRect((x + margin) * cell, (y + margin) * cell, cell, cell);
}

/**
 * Builds the tool inside box.
 *   venue: one restaurant ({ id, name }), or leave it out and give
 *   venues: a list to choose from (plus the Tawelty home page).
 */
export function mountShareLinks(box, { venue = null, venues = null, notify }) {
    if (!box) return;   // an older admin.html without this section
    const id = box.id;
    const field = (name, label, inner) => `<div class="field"><label for="${id}-${name}">${label}</label>${inner}</div>`;
    box.innerHTML = `
        <div class="two">
            ${venues ? field('venue', 'Which restaurant?', `<select id="${id}-venue" class="input"><option value="">Tawelty home page</option>${venues.map(v => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('')}</select>`) : ''}
            ${field('place', 'Where will you use it?', `<select id="${id}-place" class="input">${PLACES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}<option value="other">Somewhere else…</option></select>`)}
            ${field('opens', 'It opens', `<select id="${id}-opens" class="input"><option value="venue">The restaurant’s page</option><option value="restaurant">The booking form</option></select>`)}
            ${field('other', 'Name it, in English letters', `<input type="text" id="${id}-other" class="input" dir="ltr" maxlength="24" placeholder="ramadan poster">`)}
        </div>
        <div class="share-out">
            <canvas role="img" aria-label="QR code for this link"></canvas>
            <div><b class="share-link" dir="ltr"></b><p class="hint share-tag"></p>
                <div class="acts"><button type="button" class="btn btn-dark" data-do="copy">Copy link</button><button type="button" class="btn btn-quiet" data-do="download">Download QR code</button></div></div>
        </div>`;
    const el = (name) => box.querySelector(`#${id}-${name}`);
    const canvas = box.querySelector('canvas');
    let link = '', tag = '';

    function update() {
        const v = venues ? venues.find(x => x.id === el('venue').value) || null : venue;
        const place = el('place').value, custom = place === 'other';
        el('other').closest('.field').hidden = !custom;
        el('opens').closest('.field').hidden = !v;
        const name = custom ? slug(el('other').value) : place;
        const out = box.querySelector('.share-out');
        out.hidden = !name;
        if (!name) { link = ''; return; }
        tag = makeTag(name, v);
        // A printed QR code can't be changed, so it uses the restaurant's fixed code:
        // it keeps working if the restaurant is renamed later.
        const printed = custom || place.startsWith('qr');
        link = SITE + (v ? `?${el('opens').value}=${encodeURIComponent(printed ? v.id : v.name)}&src=${tag}` : `?src=${tag}`);
        box.querySelector('.share-link').textContent = link;
        box.querySelector('.share-tag').textContent = `Visits are counted in Growth as ${tag}.`;
        drawQr(canvas, link, 360);
    }
    box.oninput = update;
    box.onclick = async (e) => {
        const what = e.target.closest('[data-do]')?.dataset.do;
        if (!what || !link) return;
        if (what === 'copy') {
            try { await navigator.clipboard.writeText(link); notify('Link copied.'); } catch { prompt('Copy this link:', link); }
            return;
        }
        const big = document.createElement('canvas');
        drawQr(big, link, 1600);
        const a = document.createElement('a');
        a.href = big.toDataURL('image/png');
        a.download = `Tawelty_${tag}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
    };
    update();
}
