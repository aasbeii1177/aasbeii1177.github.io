// Tawelty admin portal (admin.html).
import { app, db, firebaseConfig, ADMIN_EMAIL, initializeApp } from './fb-app.js';
import { getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged, createUserWithEmailAndPassword } from './fb-auth.js';
import {
    collection, addDoc, doc, setDoc, getDocs, getDoc, deleteDoc, updateDoc, query, where, deleteField, writeBatch, serverTimestamp
} from './fb-firestore.js';
import { getStorage, ref, uploadBytes, getDownloadURL } from './fb-storage.js';
import { esc, bindActions, $ } from './utils.js';
import { syncBookings, clearOrphanSlots } from './sync.js';

const auth = getAuth(app);
const storage = getStorage(app);

let editingId = null;
let editingOldName = '';
let peakChart = null;
let reportRows = [];
let filterYear = new Date().getFullYear();
let accountsRestaurant = '';
let heroFile = null;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ── AUTH ──
function login() {
    signInWithEmailAndPassword(auth, $('email').value.trim(), $('password').value).catch((error) => {
        $('login-error').textContent = error.code === 'auth/invalid-credential' ? 'Wrong email or password.' : error.message;
        $('login-error').classList.remove('hidden');
    });
}
const logout = () => signOut(auth).then(() => window.location.reload());

onAuthStateChanged(auth, (user) => {
    const show = (dash) => {
        $('login-section').classList.toggle('hidden', dash);
        $('dashboard-section').classList.toggle('hidden', !dash);
    };
    if (!user) return show(false);
    if (user.email !== ADMIN_EMAIL) {
        signOut(auth);
        show(false);
        $('login-error').textContent = 'Access denied. Admin credentials required.';
        $('login-error').classList.remove('hidden');
        return;
    }
    show(true);
    loadRestaurants();
    refreshRequestsBadge();
});

// ── IMAGES ──
// Shrinks and centre-crops a photo before upload (16/10 cards, 2/1 home photo).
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

const cleanName = (name) => name.replace(/[^\w.\-]+/g, '_').slice(-60);

async function handleImageUpload(file) {
    if (!file) return;
    const status = $('upload-status');
    status.textContent = '⏳ Uploading image…';
    status.className = 'upload-status loading';
    status.style.display = 'block';
    try {
        const blob = await compressImage(file, 800, 0.8, 16 / 10);
        const storageRef = ref(storage, `restaurants/card_${Date.now()}_${cleanName(file.name)}`);
        await uploadBytes(storageRef, blob, { contentType: 'image/jpeg' });
        $('res-image').value = await getDownloadURL(storageRef);
        status.textContent = '✅ Image uploaded successfully!';
        status.className = 'upload-status ok';
    } catch (e) {
        status.textContent = '❌ Upload failed: ' + e.message;
        status.className = 'upload-status';
        status.style.color = 'var(--red)';
    }
}

function handleHeroImage(file) {
    if (!file) return;
    heroFile = file;
    $('hero-image-text').value = `${file.name} (ready to save)`;
    $('hero-upload-status').textContent = '✅ Image selected — press Save Background to upload.';
    $('hero-upload-status').style.display = 'block';
}

async function saveHomepageSettings() {
    if (!heroFile) return alert('Please select a background image first.');
    const btn = $('btn-save-hero');
    btn.textContent = '⏳ Uploading…';
    try {
        const blob = await compressImage(heroFile, 1920, 0.85, 2 / 1);
        const storageRef = ref(storage, `homepage/background_${Date.now()}.jpg`);
        await uploadBytes(storageRef, blob, { contentType: 'image/jpeg' });
        const url = await getDownloadURL(storageRef);
        await setDoc(doc(db, 'app_settings', 'homepage'), { backgroundImage: url, updatedAt: serverTimestamp() });
        showSuccess('✨ Homepage picture updated globally! (The site also ships img/hero-damascus.webp as the first picture new visitors see; replace that file to match.)');
        $('hero-image-text').value = '';
        $('hero-upload-status').style.display = 'none';
        heroFile = null;
    } catch (e) { alert('Error: ' + e.message); }
    finally { btn.textContent = '✨ Save Background'; }
}

// ── VENUE FORM ──
const val = (id) => $(id).value.trim();
const num = (id, fallback) => { const v = parseFloat($(id).value); return isNaN(v) ? fallback : v; };

// Every field of the form, as saved on the restaurant document.
function readForm() {
    const venueType = $('res-venue-type').value || 'restaurant';
    const tables = num('res-tables', 10);
    const close = num('res-close', 22);
    const data = {
        name: val('res-name'),
        nameAr: val('res-name-ar'),
        city: $('res-city').value,
        location: val('res-location'),
        locationAr: val('res-location-ar'),
        image: val('res-image'),
        capacity: num('res-capacity', 20),
        tables,
        onlineTables: num('res-online-tables', tables),
        duration: num('res-duration', 3),
        openTime: num('res-open', 12),
        closeTime: close === 0 ? 24 : close,
        cuisine: venueType === 'fanzone' ? (val('res-category') || 'Fan Zone') : (val('res-cuisine') || 'General'),
        cuisineAr: venueType === 'fanzone' ? '' : val('res-cuisine-ar'),
        price: val('res-price') || '$$',
        vipThreshold: num('res-vip', 3),
        isOpen: $('res-isopen').value === 'true',
        venueType,
        btnText: val('res-btn-text'),
        btnTextAr: val('res-btn-text-ar'),
        description: val('res-description'),
        descriptionAr: val('res-description-ar'),
        menuPdfUrl: val('res-menu-pdf'),
        phone: val('res-phone'),
        mapUrl: val('res-map'),
    };
    const last = parseFloat($('res-last-seating').value);
    const maxParty = parseInt($('res-max-party').value, 10);
    return { data, last: isNaN(last) ? null : last, maxParty: isNaN(maxParty) ? null : maxParty };
}

function checkUrls(d) {
    for (const [label, u] of [['Image', d.image], ['Menu link', d.menuPdfUrl], ['Google Maps link', d.mapUrl]]) {
        if (u && !/^(https?:\/\/|data:image\/)/i.test(u)) { alert(`${label} must start with https://`); return false; }
    }
    return true;
}

async function createRestaurant() {
    const { data, last, maxParty } = readForm();
    const username = val('mgr-username').toLowerCase().replace(/\s+/g, '_');
    const pass = $('mgr-pass').value;
    if (!data.name || !data.location || !username || !pass || !$('res-capacity').value) {
        return alert('Please fill all core fields including manager username and password.');
    }
    if (!checkUrls(data)) return;
    if (last !== null) data.lastSeating = last;
    if (maxParty !== null) data.maxParty = maxParty;
    data.gallery = [];
    data.menuImages = [];

    const email = `${username}@tawelty.com`;
    const btn = $('btn-submit');
    btn.innerHTML = '<div class="loader"></div> Creating…';
    btn.disabled = true;
    try {
        await addDoc(collection(db, 'restaurants'), data);
        await createManagerAccount(email, pass, data.name, username);
        showSuccess(`✨ Created! Manager logs in as: ${username}`);
        clearInputs();
        loadRestaurants();
        $('btn-add-account').style.display = 'block';
        $('extra-res-name').value = data.name;
    } catch (e) { alert('Error: ' + e.message); }
    finally { btn.innerHTML = '+ Create Everything'; btn.disabled = false; }
}

async function updateRestaurant() {
    const { data, last, maxParty } = readForm();
    if (!data.name || !data.location || !$('res-capacity').value || !$('res-duration').value || !$('res-tables').value) {
        return alert('All fields required.');
    }
    if (!checkUrls(data)) return;
    data.lastSeating = last === null ? deleteField() : last;
    data.maxParty = maxParty === null ? deleteField() : maxParty;
    const btn = $('btn-submit');
    btn.innerHTML = '<div class="loader"></div> Saving…';
    btn.disabled = true;
    try {
        await updateDoc(doc(db, 'restaurants', editingId), data);
        if (data.name !== editingOldName) {
            // Staff accounts are linked by name, so move them to the new name.
            const snap = await getDocs(query(collection(db, 'managers'), where('restaurant', '==', editingOldName)));
            await Promise.all(snap.docs.map(d => updateDoc(doc(db, 'managers', d.id), { restaurant: data.name })));
            alert('Note: bookings made under the old name keep the old name. Staff will see new bookings under the new name.');
        }
        showSuccess('✏️ Venue updated successfully!');
        cancelEdit();
        loadRestaurants();
    } catch (e) { alert('Error: ' + e.message); }
    finally { btn.disabled = false; }
}

async function loadRestaurants() {
    const box = $('restaurants-container');
    box.innerHTML = '<p style="text-align:center; color:var(--text-hint); padding:20px 0; font-size:0.85rem;"><span class="loader"></span> Loading…</p>';
    try {
        const snap = await getDocs(collection(db, 'restaurants'));
        if (snap.empty) { box.innerHTML = '<p style="text-align:center; color:var(--text-hint); padding:20px 0;">No venues found.</p>'; return; }
        box.innerHTML = snap.docs.map(d => {
            const r = d.data();
            const tables = r.tables || 10;
            const online = r.onlineTables !== undefined ? r.onlineTables : tables;
            const badge = r.isOpen !== false
                ? '<span class="badge badge-active">Active</span>'
                : '<span class="badge badge-hidden">Hidden</span>';
            return `
            <div class="res-item">
                <div class="res-info">
                    <div class="res-name">${esc(r.name)} ${badge} <span style="font-weight:400; font-size:0.72rem; color:var(--text-hint);">${esc(r.city || 'Damascus')}</span></div>
                    <div class="res-meta">${esc(r.location)} &nbsp;·&nbsp; ${esc(online)}/${esc(tables)} tables online &nbsp;·&nbsp; VIP after ${esc(r.vipThreshold || 3)} visits</div>
                </div>
                <div style="flex-shrink:0;">
                    <button type="button" class="btn-action" style="background:rgba(201,168,76,0.12); color:var(--gold-dark);" data-action="openAccounts" data-name="${esc(r.name)}" title="Manager accounts">👤</button>
                    <button type="button" class="btn-action" style="background:rgba(39,174,96,0.1); color:#27ae60;" data-action="copyBookingLink" data-name="${esc(r.name)}" title="Copy booking link">🔗</button>
                    <button type="button" class="btn-action btn-edit" data-action="startEdit" data-id="${esc(d.id)}" title="Edit">✏️</button>
                    <button type="button" class="btn-action btn-delete" data-action="deleteRestaurant" data-id="${esc(d.id)}" data-name="${esc(r.name)}" title="Delete">🗑️</button>
                </div>
            </div>`;
        }).join('');
    } catch (e) { console.error(e); }
}

async function startEdit(id) {
    let r = {};
    try {
        const snap = await getDoc(doc(db, 'restaurants', id));
        if (snap.exists()) r = snap.data();
    } catch (e) { console.error(e); return; }
    editingId = id;
    editingOldName = r.name || '';
    const set = (fid, v) => { $(fid).value = v ?? ''; };
    set('res-name', r.name);
    set('res-name-ar', r.nameAr);
    $('res-venue-type').value = r.venueType || 'restaurant';
    toggleVenueType();
    set('res-category', r.venueType === 'fanzone' ? r.cuisine : '');
    $('res-city').value = r.city || 'Damascus';
    set('res-location', r.location);
    set('res-location-ar', r.locationAr);
    set('res-image', r.image);
    const status = $('upload-status');
    if ((r.image || '').length > 500) { status.textContent = '✅ Saved image attached'; status.className = 'upload-status ok'; status.style.display = 'block'; }
    else status.style.display = 'none';
    set('res-capacity', r.capacity ?? 20);
    set('res-tables', r.tables ?? 10);
    set('res-online-tables', r.onlineTables ?? r.tables ?? 10);
    set('res-duration', r.duration ?? 3);
    set('res-open', r.openTime ?? 12);
    set('res-close', r.closeTime ?? 22);
    set('res-last-seating', r.lastSeating);
    set('res-max-party', r.maxParty);
    set('res-cuisine', r.venueType === 'fanzone' ? '' : r.cuisine);
    set('res-cuisine-ar', r.cuisineAr);
    set('res-price', r.price || '$$');
    set('res-vip', r.vipThreshold || 3);
    $('res-isopen').value = r.isOpen !== false ? 'true' : 'false';
    set('res-description', r.description);
    set('res-description-ar', r.descriptionAr);
    set('res-menu-pdf', r.menuPdfUrl);
    set('res-phone', r.phone);
    set('res-map', r.mapUrl);
    set('res-btn-text', r.btnText);
    set('res-btn-text-ar', r.btnTextAr);
    $('form-title').textContent = 'Edit Venue';
    $('btn-submit').textContent = 'Save Changes';
    $('manager-section').style.display = 'none';
    $('btn-cancel').style.display = 'block';
    window.scrollTo(0, 0);
}

function cancelEdit() {
    editingId = null;
    editingOldName = '';
    clearInputs();
    $('form-title').textContent = 'Setup New Venue';
    $('btn-submit').textContent = '+ Create Everything';
    $('manager-section').style.display = 'block';
    $('btn-cancel').style.display = 'none';
}

function clearInputs() {
    ['res-name', 'res-name-ar', 'res-location', 'res-location-ar', 'res-image', 'res-capacity', 'res-tables', 'res-online-tables',
        'res-duration', 'res-open', 'res-close', 'res-last-seating', 'res-max-party', 'res-cuisine', 'res-cuisine-ar', 'res-category',
        'mgr-username', 'mgr-pass', 'res-description', 'res-description-ar', 'res-menu-pdf', 'res-phone', 'res-map',
        'res-btn-text', 'res-btn-text-ar'].forEach(id => { $(id).value = ''; });
    $('res-city').value = 'Damascus';
    $('res-price').value = '$$';
    $('res-vip').value = '3';
    $('res-isopen').value = 'true';
    $('upload-status').style.display = 'none';
    $('mgr-username-preview').textContent = '';
}

function toggleVenueType() {
    const fan = $('res-venue-type').value === 'fanzone';
    $('cuisine-field').style.display = fan ? 'none' : '';
    $('category-field').style.display = fan ? '' : 'none';
}

async function deleteRestaurant(id, name) {
    if (!confirm(`Delete "${name}"? This cannot be undone.`)) return;
    try { await deleteDoc(doc(db, 'restaurants', id)); loadRestaurants(); }
    catch (e) { alert('Error: ' + e.message); }
}

function copyBookingLink(name) {
    const link = `https://taweltysy.com/?restaurant=${encodeURIComponent(name)}`;
    navigator.clipboard.writeText(link)
        .then(() => showSuccess(`🔗 Link copied! Share it with ${name}. (Use ?venue= instead of ?restaurant= to open the profile.)`))
        .catch(() => prompt('Copy this link:', link));
}

function showSuccess(text) {
    const msg = $('msg');
    msg.textContent = text;
    msg.style.display = 'block';
    setTimeout(() => { msg.style.display = 'none'; }, 4500);
}

// ── JOIN-US REQUESTS ──
async function refreshRequestsBadge() {
    try {
        const snap = await getDocs(collection(db, 'signup_requests'));
        const pending = snap.docs.filter(d => (d.data().status || 'pending') === 'pending').length;
        $('requests-badge').innerHTML = pending > 0 ? `<span class="tab-count">${pending}</span>` : '';
    } catch (e) { console.error(e); }
}

async function loadRequests() {
    const box = $('requests-container');
    box.innerHTML = '<p style="text-align:center; color:var(--text-hint); padding:20px 0; font-size:0.85rem;"><span class="loader"></span> Loading…</p>';
    try {
        const snap = await getDocs(collection(db, 'signup_requests'));
        if (snap.empty) { box.innerHTML = '<p style="text-align:center; color:var(--text-hint); padding:20px 0;">No requests yet.</p>'; return; }
        const requests = snap.docs.map(d => ({ id: d.id, ...d.data() }))
            .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
        box.innerHTML = requests.map(r => {
            const status = r.status || 'pending';
            const badge = status === 'accepted' ? '<span class="badge badge-active">Accepted</span>'
                : status === 'rejected' ? '<span class="badge badge-rejected">Rejected</span>'
                    : '<span class="badge badge-pending">Pending</span>';
            const contact = [
                r.ownerName ? `👤 ${esc(r.ownerName)}` : '',
                r.phone ? `📱 +${esc(r.phone)}` : '',
                r.email ? `✉️ ${esc(r.email)}` : '',
            ].filter(Boolean).join(' &nbsp;·&nbsp; ');
            const actions = status === 'pending'
                ? `<button type="button" class="btn-action btn-accept" data-action="acceptRequest" data-id="${esc(r.id)}">✓ Accept</button>
                   <button type="button" class="btn-action btn-delete" data-action="rejectRequest" data-id="${esc(r.id)}">✕ Reject</button>`
                : `<button type="button" class="btn-action btn-edit" data-action="acceptRequest" data-id="${esc(r.id)}">↻ Fill Form Again</button>`;
            return `
            <div class="res-item" style="flex-direction:column; align-items:stretch;">
                <div style="display:flex; justify-content:space-between; align-items:flex-start; width:100%;">
                    <div class="res-info">
                        <div class="res-name">${esc(r.name || r.nameAr || 'Unnamed')} ${r.nameAr ? `<span dir="rtl">(${esc(r.nameAr)})</span>` : ''} ${badge}</div>
                        <div class="res-meta">${esc(r.type || 'Restaurant')}${r.cuisine ? ' · ' + esc(r.cuisine) : ''} &nbsp;·&nbsp; ${esc(r.city || '')}, ${esc(r.location || '')}</div>
                    </div>
                    <div style="flex-shrink:0;">${actions}</div>
                </div>
                ${contact ? `<div class="request-note">${contact}${r.message ? `<br>💬 ${esc(r.message)}` : ''}</div>` : ''}
            </div>`;
        }).join('');
    } catch (e) {
        console.error(e);
        box.innerHTML = '<p style="text-align:center; color:var(--red); padding:20px 0; font-size:0.85rem;">Error loading requests.</p>';
    }
}

async function acceptRequest(id) {
    try {
        const snap = await getDoc(doc(db, 'signup_requests', id));
        if (!snap.exists()) return alert('Request not found.');
        const r = snap.data();
        cancelEdit();
        $('res-name').value = r.name || '';
        $('res-name-ar').value = r.nameAr || '';
        $('res-city').value = r.city || 'Damascus';
        $('res-location').value = r.location || '';
        $('res-venue-type').value = 'restaurant';
        toggleVenueType();
        $('res-cuisine').value = r.cuisine || r.type || 'General';
        if ((r.status || 'pending') === 'pending') {
            await updateDoc(doc(db, 'signup_requests', id), { status: 'accepted', acceptedAt: serverTimestamp() });
            loadRequests();
            refreshRequestsBadge();
        }
        window.scrollTo(0, 0);
        showSuccess('📋 Request loaded into the form below — finish the remaining details and submit.');
    } catch (e) { alert('Error: ' + e.message); }
}

async function rejectRequest(id) {
    if (!confirm('Reject this request?')) return;
    try {
        await updateDoc(doc(db, 'signup_requests', id), { status: 'rejected', rejectedAt: serverTimestamp() });
        loadRequests();
        refreshRequestsBadge();
    } catch (e) { alert('Error: ' + e.message); }
}

// ── MANAGER ACCOUNTS ──
const usernameOf = (raw) => raw.trim().toLowerCase().replace(/\s+/g, '_');

// Creates the sign-in account on a second Firebase app, so the admin stays signed in.
async function createManagerAccount(email, pass, restaurant, username) {
    const secondary = initializeApp(firebaseConfig, 'Secondary-' + Date.now());
    await createUserWithEmailAndPassword(getAuth(secondary), email, pass);
    await signOut(getAuth(secondary));
    await setDoc(doc(db, 'managers', email), { restaurant, username, createdAt: serverTimestamp() });
}

async function createExtraAccount() {
    const restaurant = val('extra-res-name');
    const username = usernameOf($('extra-username').value);
    const pass = $('extra-pass').value;
    if (!restaurant || !username || !pass) return alert('Please fill all fields.');
    const btn = $('btn-extra-create');
    btn.innerHTML = '<div class="loader"></div> Creating…';
    btn.disabled = true;
    try {
        await createManagerAccount(`${username}@tawelty.com`, pass, restaurant, username);
        const msg = $('extra-msg');
        msg.textContent = `✅ Account created! Login: ${username}`;
        msg.style.display = 'block';
        $('extra-username').value = '';
        $('extra-pass').value = '';
        $('extra-username-preview').textContent = '';
        setTimeout(() => { msg.style.display = 'none'; }, 4000);
    } catch (e) { alert('Error: ' + e.message); }
    finally { btn.innerHTML = '+ Create Account'; btn.disabled = false; }
}

async function openAccounts(name) {
    accountsRestaurant = name;
    $('accounts-modal-title').textContent = name;
    $('accounts-modal-sub').textContent = 'Manager accounts for this restaurant';
    $('modal-new-username').value = '';
    $('modal-new-pass').value = '';
    $('modal-username-preview').textContent = '';
    $('modal-add-msg').style.display = 'none';
    const modal = $('accounts-modal');
    modal.classList.remove('hidden');
    modal.style.display = 'flex';
    await loadAccountsList();
}

function closeAccounts() {
    const modal = $('accounts-modal');
    modal.classList.add('hidden');
    modal.style.display = 'none';
}

async function loadAccountsList() {
    const list = $('accounts-list');
    list.innerHTML = '<div style="color:var(--text-hint); font-size:0.82rem; text-align:center; padding:16px 0;">Loading…</div>';
    try {
        const snap = await getDocs(query(collection(db, 'managers'), where('restaurant', '==', accountsRestaurant)));
        if (snap.empty) {
            list.innerHTML = '<div style="color:var(--text-hint); font-size:0.82rem; text-align:center; padding:12px 0;">No accounts found.</div>';
            return;
        }
        list.innerHTML = snap.docs.map(d => {
            const username = d.data().username || d.id.replace('@tawelty.com', '');
            return `
            <div class="account-item">
                <div>
                    <div class="account-username">👤 ${esc(username)}</div>
                    <div class="account-email">${esc(d.id)}</div>
                </div>
                <div style="display:flex; gap:6px; flex-shrink:0;">
                    <button type="button" class="btn-reset-pass" data-action="resetPassword" data-email="${esc(d.id)}" data-username="${esc(username)}">🔑 Reset</button>
                    <button type="button" class="btn-reset-pass" style="background:var(--red-pale); color:var(--red); border-color:rgba(192,57,43,0.2);" data-action="deleteAccount" data-email="${esc(d.id)}" data-username="${esc(username)}" aria-label="Delete account">🗑️</button>
                </div>
            </div>`;
        }).join('');
    } catch (e) {
        console.error(e);
        list.innerHTML = '<div style="color:var(--red); font-size:0.82rem; text-align:center; padding:12px 0;">Error loading accounts.</div>';
    }
}

async function addAccountFromModal() {
    const username = usernameOf($('modal-new-username').value);
    const pass = $('modal-new-pass').value;
    if (!username || !pass) return alert('Please enter a username and password.');
    if (!accountsRestaurant) return alert('No restaurant selected.');
    const btn = $('btn-modal-add');
    btn.innerHTML = '<div class="loader"></div> Creating…';
    btn.disabled = true;
    try {
        await createManagerAccount(`${username}@tawelty.com`, pass, accountsRestaurant, username);
        const msg = $('modal-add-msg');
        msg.textContent = `✅ Account created! Username: ${username}`;
        msg.style.display = 'block';
        $('modal-new-username').value = '';
        $('modal-new-pass').value = '';
        $('modal-username-preview').textContent = '';
        setTimeout(() => { msg.style.display = 'none'; }, 4000);
        await loadAccountsList();
    } catch (e) { alert('Error: ' + e.message); }
    finally { btn.innerHTML = '+ Add Account'; btn.disabled = false; }
}

async function deleteAccount(email, username) {
    if (!confirm(`Delete account "${username}"?\n\nThis removes their access to the staff portal immediately.`)) return;
    try {
        await deleteDoc(doc(db, 'managers', email));
        await loadAccountsList();
    } catch (e) { alert('Error deleting account: ' + e.message); }
}

// The browser can't change another person's password. If the sign-in account
// still exists, it has to be deleted in the Firebase console first; the staff
// access record is only replaced once the new password works.
async function resetPassword(email, username) {
    const pass = prompt(`Set new password for "${username}":\n(Minimum 6 characters)`);
    if (pass === null) return;
    if (pass.trim().length < 6) return alert('Password must be at least 6 characters.');
    try {
        await createManagerAccount(email, pass, accountsRestaurant, username);
        alert(`✅ Password set for "${username}". They can now log in with the new password.`);
        await loadAccountsList();
    } catch (e) {
        if (e.code === 'auth/email-already-in-use') {
            alert(`This account still exists, so its password can't be changed from here.\n\nIn the Firebase console, open Authentication → Users, delete ${email}, then press Reset again. Their staff access stays in place meanwhile.`);
        } else {
            alert('Error: ' + e.message);
        }
    }
}

// ── ANALYTICS ──
function initMonthPicker() {
    const year = new Date().getFullYear();
    let html = '';
    for (let y = year + 1; y >= year - 3; y--) html += `<option value="${y}" ${y === year ? 'selected' : ''}>${y}</option>`;
    $('picker-year').innerHTML = html;
    filterYear = year;
    $('analytics-month-hidden').value = '';
    renderMonthGrid();
}

function renderMonthGrid() {
    const selected = $('analytics-month-hidden').value;
    $('month-grid').innerHTML = MONTHS.map((m, i) => {
        const v = `${filterYear}-${String(i + 1).padStart(2, '0')}`;
        return `<button type="button" class="month-btn ${selected === v ? 'active' : ''}" data-action="selectMonth" data-month="${v}">${m}</button>`;
    }).join('');
    $('btn-all-time').classList.toggle('active', selected === '');
}

function switchAdminView(view) {
    ['venues', 'requests', 'analytics'].forEach(k => {
        $(`view-${k}`).classList.toggle('hidden', k !== view);
        $(`tab-${k}`).classList.toggle('active', k === view);
    });
    if (view === 'requests') loadRequests();
    else if (view === 'analytics') { populateAnalyticsDropdown(); initMonthPicker(); }
}

async function populateAnalyticsDropdown() {
    const select = $('analytics-res-select');
    select.innerHTML = '<option value="">Loading…</option>';
    try {
        const snap = await getDocs(collection(db, 'restaurants'));
        select.innerHTML = '<option value="ALL">All Restaurants Overview</option>' +
            snap.docs.map(d => `<option value="${esc(d.data().name)}">${esc(d.data().name)}</option>`).join('');
        generateReport();
    } catch (e) { console.error(e); }
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

async function generateReport() {
    const name = $('analytics-res-select').value;
    const month = $('analytics-month-hidden').value;
    if (!name) return;
    const q = name === 'ALL' ? collection(db, 'reservations') : query(collection(db, 'reservations'), where('restaurant', '==', name));
    try {
        const snapshot = await getDocs(q);
        let total = 0, seated = 0, guests = 0, upcoming = 0, noShows = 0, cancels = 0, reviewsHtml = '';
        const byDay = {};
        reportRows = [];
        snapshot.forEach(d => {
            const r = d.data();
            if (month && r.date && r.date.substring(0, 7) !== month) return;
            reportRows.push(r);
            total++;
            const dayName = r.date ? DAYS[new Date(r.date + 'T12:00:00Z').getUTCDay()] : null;
            if (r.archived === true || r.status === 'Declined') cancels++;
            else if (r.status === 'No-Show') noShows++;
            else if (r.status === 'Seated' || r.status === 'Finished') {
                seated++; guests += parseInt(r.persons || 0, 10);
                if (dayName) byDay[dayName] = (byDay[dayName] || 0) + 1;
            } else if (r.status === 'Accepted') {
                upcoming++;
                if (dayName) byDay[dayName] = (byDay[dayName] || 0) + 1;
            }
            if (r.isReviewed) {
                const stars = '⭐'.repeat(Math.max(0, Math.min(5, Number(r.rating) || 0)));
                const title = name === 'ALL'
                    ? `${esc(r.restaurant)} <span style="font-weight:400; color:var(--text-hint);">(${esc(r.name)})</span>`
                    : esc(r.name);
                reviewsHtml += `<div class="review-card"><div class="review-header"><span class="review-name">${title}</span><span style="font-size:0.7rem; color:var(--text-hint);">${esc(r.date)}</span></div><div class="review-stars">${stars}</div><p class="review-text">${r.reviewText ? `"${esc(r.reviewText)}"` : 'No comment.'}</p></div>`;
            }
        });
        $('stat-total').textContent = total;
        $('stat-seated').textContent = seated;
        $('stat-guests').textContent = `${guests} Guests`;
        $('stat-upcoming').textContent = upcoming;
        $('stat-noshow').textContent = noShows;
        $('stat-cancel').textContent = cancels;
        $('reviews-container').innerHTML = reviewsHtml || '<p style="text-align:center; color:var(--text-hint); font-size:0.82rem; padding:20px 0;">No reviews for this period.</p>';
        drawChart(byDay);
    } catch (e) { console.error(e); }
}

function drawChart(byDay) {
    if (typeof Chart === 'undefined') return;
    const order = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    if (peakChart) peakChart.destroy();
    peakChart = new Chart($('peakChart').getContext('2d'), {
        type: 'bar',
        data: { labels: order, datasets: [{ label: 'Reservations', data: order.map(d => byDay[d] || 0), backgroundColor: '#C9A84C', borderRadius: 6 }] },
        options: {
            responsive: true,
            scales: {
                y: { beginAtZero: true, grid: { color: '#eee' }, ticks: { color: '#999', stepSize: 1 } },
                x: { grid: { display: false }, ticks: { color: '#999' } },
            },
            plugins: { legend: { display: false } },
        },
    });
}

function exportToCSV() {
    if (!reportRows.length) return alert('No data to export.');
    // Cells that start with = + - @ would run as formulas in Excel: prefix them.
    const cell = (v) => {
        let s = String(v ?? '');
        if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
        return `"${s.replace(/"/g, '""')}"`;
    };
    const headers = ['Restaurant', 'Customer Name', 'Phone', 'Date', 'Time', 'Guests', 'Status', 'Duration', 'Rating', 'Comment', 'Note'];
    const rows = reportRows.map(r => [
        cell(r.restaurant), cell(r.name || 'Walk-in'),
        r.phone && /^\d+$/.test(r.phone) ? `="${r.phone}"` : cell(r.phone || 'N/A'),
        cell(r.date || 'N/A'), cell(r.time || 'N/A'), cell(r.persons || '0'),
        cell(r.archived ? 'Archived/Cancelled' : (r.status || 'Unknown')),
        cell(r.duration || '3'), cell(r.isReviewed ? r.rating : 'N/A'), cell(r.isReviewed ? r.reviewText : 'N/A'), cell(r.note || ''),
    ].join(','));
    const blob = new Blob(['\uFEFF' + [headers.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    const name = $('analytics-res-select').value;
    const month = $('analytics-month-hidden').value || 'All_Time';
    link.href = URL.createObjectURL(blob);
    link.download = `Tawelty_${name === 'ALL' ? 'All' : name.replace(/\s+/g, '_')}_${month}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
}

// ── AVAILABILITY & REVIEWS (one-time preparation, safe to repeat) ──
async function prepareAll() {
    const btn = $('btn-prepare');
    const msg = $('prep-msg');
    btn.disabled = true;
    btn.textContent = '⏳ Working…';
    msg.textContent = '';
    try {
        const read = async () => (await getDocs(collection(db, 'reservations'))).docs.map(d => ({ id: d.id, data: d.data() }));
        let changed = await syncBookings(await read());
        // A second pass publishes reviews for bookings that only just got their code.
        changed += await syncBookings(await read());
        const bookings = await read();
        const restaurants = [...new Set(bookings.map(b => b.data.restaurant).filter(Boolean))];
        let removed = 0;
        for (const r of restaurants) removed += await clearOrphanSlots(r, bookings.filter(b => b.data.restaurant === r), 30);
        msg.textContent = `✅ Done: ${changed} update(s) written, ${removed} empty hold(s) removed. You can now publish the new Firestore rules.`;
    } catch (e) {
        console.error(e);
        msg.textContent = '❌ ' + e.message;
    } finally {
        btn.disabled = false;
        btn.textContent = '🔄 Prepare availability and reviews';
    }
}

// ── DANGER ZONE ──
async function clearAllData() {
    if (prompt('⚠️ WARNING: This will permanently delete ALL reservations, their availability slots and published reviews.\n\nType RESET in all caps to confirm:') !== 'RESET') return;
    const btn = $('btn-reset-data');
    btn.innerHTML = '<div class="loader"></div> Erasing…';
    try {
        for (const name of ['reservations', 'slots', 'reviewKeys', 'reviews']) {
            const snap = await getDocs(collection(db, name));
            for (let i = 0; i < snap.docs.length; i += 400) {
                const b = writeBatch(db);
                snap.docs.slice(i, i + 400).forEach(d => b.delete(d.ref));
                await b.commit();
            }
        }
        showSuccess('🧨 All test bookings erased.');
    } catch (e) { alert('Error: ' + e.message); }
    finally { btn.textContent = '🧨 Erase All Test Bookings'; }
}

// ── WIRING ──
bindActions({
    login, logout,
    pickFile: (el) => $(el.dataset.target).click(),
    handleSubmit: () => (editingId ? updateRestaurant() : createRestaurant()),
    cancelEdit,
    toggleExtraAccount: () => { const s = $('extra-account-section'); s.style.display = s.style.display === 'none' ? 'block' : 'none'; },
    createExtraAccount,
    saveHomepageSettings,
    switchAdminView: (el) => switchAdminView(el.dataset.view),
    exportToCSV,
    selectAllTime: () => { $('analytics-month-hidden').value = ''; renderMonthGrid(); generateReport(); },
    selectMonth: (el) => { $('analytics-month-hidden').value = el.dataset.month; renderMonthGrid(); generateReport(); },
    clearAllData,
    prepareAll,
    openAccounts: (el) => openAccounts(el.dataset.name),
    closeAccountsPanel: closeAccounts,
    addAccountFromModal,
    resetPassword: (el) => resetPassword(el.dataset.email, el.dataset.username),
    deleteAccount: (el) => deleteAccount(el.dataset.email, el.dataset.username),
    copyBookingLink: (el) => copyBookingLink(el.dataset.name),
    startEdit: (el) => startEdit(el.dataset.id),
    deleteRestaurant: (el) => deleteRestaurant(el.dataset.id, el.dataset.name),
    acceptRequest: (el) => acceptRequest(el.dataset.id),
    rejectRequest: (el) => rejectRequest(el.dataset.id),
});

$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
$('image-file-input').addEventListener('change', (e) => handleImageUpload(e.target.files[0]));
$('hero-file-input').addEventListener('change', (e) => handleHeroImage(e.target.files[0]));
$('res-venue-type').addEventListener('change', toggleVenueType);
$('analytics-res-select').addEventListener('change', generateReport);
$('picker-year').addEventListener('change', () => { filterYear = parseInt($('picker-year').value, 10); renderMonthGrid(); });
$('mgr-username').addEventListener('input', () => {
    const v = usernameOf($('mgr-username').value);
    $('mgr-username-preview').textContent = v ? `Login will be: ${v}@tawelty.com` : '';
});
$('extra-username').addEventListener('input', () => {
    const v = usernameOf($('extra-username').value);
    $('extra-username-preview').textContent = v ? `Login: ${v}@tawelty.com` : '';
});
$('modal-new-username').addEventListener('input', () => {
    const v = usernameOf($('modal-new-username').value);
    $('modal-username-preview').textContent = v ? `Login: ${v}@tawelty.com` : '';
});
