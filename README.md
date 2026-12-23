# Tawelty (taweltysy.com)

Plain HTML, CSS and JavaScript. No build step: upload the files to the GitHub Pages repo and they work as they are.

## Where things are

| Path | What it is |
|---|---|
| `index.html`, `index_ar.html` | Customer site, English and Arabic (same layout, same code) |
| `css/site.css` | Customer styles, one file for both languages |
| `js/app.js` | Customer app: table finder, restaurant page, one-screen booking, events, My bookings, waitlist, Join us |
| `js/i18n.js` | Every customer-facing text in English and Arabic |
| `js/booking-core.js` | Opening hours, time slots, party size and seat counting (shared by site and staff) |
| `js/sync.js` | Keeps the public availability list and published reviews up to date (used by staff and admin) |
| `js/time.js` | Damascus time (UTC+3), same logic as before |
| `js/utils.js` | Safe text output, phone checks, WhatsApp links, date and time formatting |
| `js/countries.js` | Country codes for phone fields |
| `js/fb-*.js` | Firebase setup. The SDK version is set in one place per module (now 12.19.0) |
| `js/lang.js` | Sends Arabic-language visitors to `index_ar.html` (unless they picked English) |
| `sw.js`, `js/sw-register.js`, `manifest*.json` | Home screen app (PWA) for the customer site |
| `staff/` | Restaurant staff portal (`staff/js/staff.js`, `staff/js/i18n.js`, `staff/css/staff.css`, its own `sw.js`) |
| `admin.html`, `js/admin.js`, `css/admin.css` | Admin panel |
| `privacy.html`, `privacy_ar.html` | Short privacy note |
| `img/` | Logo (transparent), hero image (laptops), sharing image, app icons, default venue drawing |
| `robots.txt`, `sitemap.xml` | Search engines (admin, staff and design pages are hidden) |
| `_firebase/` | `firestore.rules`, `storage.rules`, `firebase.json`. GitHub Pages does not publish this folder |
| `CNAME`, `Askim.jpg`, `logo.jpeg` | Kept from the old repo |

All old addresses still work: `/`, `/index_ar.html`, `/admin.html`, `/staff/`, `/staff/index_ar.html`, `?restaurant=Name`.
New: `?venue=Name` opens a restaurant page, `?booking=CODE` opens one booking.

## New in v8: staff and admin redesign

Same logo, colours and fonts as the customer site. The database rules are the same as v6 and v7.

**Staff portal**
- Four screens: Today, Calendar, Waitlist, Venue. Today is split into New, Arriving and Seated.
- Each booking shows one main button. Call, WhatsApp reminder, edit and cancel are behind the three dots.
- New requests show how many seats are already booked at that time.
- Seat, Finish, No-show and Cancel can be undone for a few seconds.
- Walk-ins can be seated straight away, and their name and phone are optional.
- The alert sound is made in the browser instead of loaded from another website.

**Admin page**
- Side menu: Overview, Venues, Requests, Reports, Settings.
- A venue is set up in five tabs. Mistakes open the right tab and mark the field.
- Live / Hidden works with one press.
- Overview lists the restaurants that haven't answered booking requests.
- Deleting a venue asks you to type its name.

## Updating from v6 or v7

1. Upload all the files, replacing the old ones.
2. Delete these from the repo if they are there: `staff/css/staff-en.css`, `staff/css/staff-ar.css`, `css/customer-en.css`, `css/customer-ar.css`, `css/shared.css`.
3. Reload the staff portal once on each restaurant's device.

Nothing to do in Firebase if the v6 rules are already published.

## New in v7: customer site redesign

- Same logo, colours and fonts, new layout. English and Arabic share one stylesheet.
- Guests pick day, time and number of people on the home page. Each restaurant shows its three closest free times.
- Booking is one screen instead of three steps. Availability is checked again when the guest presses Send.
- The 15-minute rule is shown above the button as a sentence. The tick box is gone.
- The phone's Back button returns to the list instead of leaving the site.
- The homepage photo set in the admin page shows on laptops only.

## What changed in v6

**Security and privacy**
- Guest phone numbers and names are no longer readable by anyone. The public site now reads a separate availability list (`slots`) that holds times and party sizes only.
- My Bookings no longer searches by phone. Each booking has a private code and link (saved on the guest's phone and sent in the WhatsApp messages from staff). Only someone with the code can see, cancel or review that booking.
- Restaurant names, descriptions and reviews are escaped before they are shown, and inline click handlers are gone, so typed text can't run as code. Content Security Policy added on every page.
- New `firestore.rules`: staff see only their own restaurant, guests can only create valid bookings, reviews can't be faked or deleted by staff, Join Us and waitlist are write-only. Tested against a local Firestore: 88 of 88 checks pass.
- `storage.rules`: only admin and that restaurant's staff can upload images (under 5 MB).
- Admin password reset no longer deletes the manager link first.

**Booking**
- Time slots stop at the restaurant's closing time (or Last Seating if set) and sittings never run past closing.
- Party size limited to the restaurant's Max party (default 20, never more than capacity).
- Guests can add a note (allergies, occasion). Staff see it.
- The success screen says the booking is a request until the restaurant confirms, and shows the private link.
- Dates show in the Gregorian calendar in Arabic, and the day no longer shifts when viewed from Canada. Damascus time logic is unchanged.

**Pages and layout**
- Each restaurant has its own link and page, phone and map links, menu link, Arabic description and cuisine fields.
- Bottom bar no longer covers the reserve button; hero no longer hides the booking form.
- Cuisine filters come from real restaurants. The "restaurants" count only shows from 5 restaurants up.
- Removed claims the site can't keep ("Instant confirmation").
- Zoom is allowed again; buttons work by keyboard; focus outlines.
- Search engine and sharing tags, Arabic/English alternates, sitemap, robots.txt, proper PNG app icons.

**Home screen app**
- Service workers only touch Tawelty's own files and caches, so they no longer break your other sites on taweltysy.com (like /calendar).

## Putting it live if v6 was never installed (in this order)

1. Upload every file in this folder to the `aasbeii1177.github.io` repo (replace the old files). Delete `design_v2.html` from the repo.
2. Straight after that, in the Firebase console (project `tawelty-realtime`): Firestore Database → Rules → copy your current rules somewhere safe, then paste `_firebase/firestore.rules` → Publish. If you use Storage: Storage → Rules → paste `_firebase/storage.rules` → Publish.
3. Open `taweltysy.com/admin.html`, sign in, and press **Prepare availability and reviews**. This copies existing bookings into the new availability list and publishes past reviews. Wait for the done message. Do steps 1 to 3 at a quiet hour: until step 3 finishes, the site can't see older bookings and could offer a taken table.
4. Open the staff portal once on each restaurant's device so it refreshes.
5. Test: make a booking on the site, accept it in the staff portal, open the link in the WhatsApp message.

If anything breaks, put back BOTH the old files and your old rules. The new site needs the new rules (unless your old rules already allowed the `slots` and `reviews` collections).

When you change files later, raise `VERSION` at the top of `sw.js` and `staff/sw.js` so phones pick up the new version.
