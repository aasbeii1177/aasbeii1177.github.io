# Tawelty (taweltysy.com)

Plain HTML, CSS and JavaScript. No build step: upload the files to the GitHub Pages repo and they work as they are.

## Where things are

| Path | What it is |
|---|---|
| `index.html`, `index_ar.html` | Customer site, English and Arabic (same layout, same code) |
| `css/site.css` | Customer styles, one file for both languages |
| `js/app.js` | Customer app: table finder, restaurant page, one-screen booking, My bookings, waitlist, Join us |
| `js/track.js` | Anonymous visit counting (see v8.2) |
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
| `admin.html`, `js/admin.js`, `js/admin-stats.js`, `css/admin.css` | Admin panel (`admin-stats.js` is the Growth screen) |
| `privacy.html`, `privacy_ar.html` | Short privacy note |
| `img/` | Logo (transparent), hero image (laptops), sharing image, app icons, default venue drawing |
| `robots.txt`, `sitemap.xml` | Search engines (admin, staff and design pages are hidden) |
| `_firebase/` | `firestore.rules`, `storage.rules`, `firebase.json`. GitHub Pages does not publish this folder |
| `CNAME`, `Askim.jpg`, `logo.jpeg` | Kept from the old repo |

All old addresses still work: `/`, `/index_ar.html`, `/admin.html`, `/staff/`, `/staff/index_ar.html`, `?restaurant=Name`.
New: `?venue=Name` opens a restaurant page, `?booking=CODE` opens one booking.

## New in v8.6: notifications on locked phones (staff portal)

New requests reach staff phones like a normal app notification, also when the phone is locked or another app is open. They repeat after 1 and 3 minutes until someone answers. The website can't do this alone: a small program on Firebase (`_firebase/functions`) sends them.

**Set it up once (needs the Firebase Blaze plan and a computer):**

1. Upload all the site files as usual.
2. Install Node.js 22 or newer from nodejs.org.
3. Unzip this package on the computer. Open a terminal in its `_firebase` folder (Windows: open the folder, type `cmd` in the address bar, press Enter).
4. Run these one at a time:
   - `npm install -g firebase-tools`
   - `firebase login` (sign in with the Google account that owns Tawelty)
   - `cd functions` then `npm install` then `cd ..`
   - `firebase deploy --only functions,firestore:rules`
5. If the first deploy says a permission is still being prepared, wait 5 minutes and run the last command again.

The last command also publishes `firestore.rules`, so there is nothing to paste in the console.

**On each staff phone:** sign in to the staff portal, press Turn on, allow notifications, then lock the phone. A test arrives in about 10 seconds. iPhone and iPad need iOS 16.4 or newer, and the portal must first be added to the Home Screen.

- Don't upload `_firebase/functions/node_modules` to GitHub.
- A notification shows the guest's name, party size and time, never the phone number.
- Signing out removes the device. Removing a login in admin also stops its notifications.
- New collection: `staff_devices`.

## New in v8.5: louder alerts and table numbers (staff portal)

- A new request rings every 4 seconds until someone presses "See it" or answers it. Tonight's requests that are still waiting ring again every 5 minutes.
- If the browser has the sound blocked, a red bar says so. One tap turns it on.
- The screen stays on while the portal is open (Venue → Account to turn off, per device).
- Table numbers: Seat asks which table, with taken and reserved tables marked. Joined tables are written 7+8. Stored as `table` on the booking. Can be turned off per device in Venue → Account.
- `firestore.rules` is unchanged.

## New in v8.4

- Staff portal: a language button is always visible (side menu on laptops, top bar on phones), and each device remembers its language. Pause moved beside the seat counter.

## Fixed in v8.3.1

- Right after an upload, the browser could show the old `admin.html` with the new code, and opening a venue failed ("Cannot read properties of null"). The admin page now fetches its new version by itself.
- When changing `admin.html` or `js/admin.js`, change the version number in both.

## New in v8.3: links and QR codes with the name built in

- Admin → Venues → a restaurant → Contact and links, or the bottom of Growth: choose where the link will be used and get the link and its QR code (PNG) with `src=` already added. Files: `js/share-links.js`, `js/qrcode.js` (MIT, unchanged copy).
- QR links use the restaurant's fixed code, so printed codes keep working after a rename. They stop working if the venue is deleted.
- Fixed: a link that opened a restaurant page (`?venue=…&src=…`) was counted as "direct", because the address was cleared before the name was read.
- `firestore.rules` is the same as v8.2.

## Fixed in v8.2.1

- Search words that look like a phone number are no longer saved with visit records, as the privacy page promises.
- Growth: bookings after midnight count for the night they belong to, as in Overview and Reports, and show after 11 PM in the hours chart.
- Growth: fake or odd visit records can't add rows for restaurants that don't exist or break the search lists.
- Overview: "Venues live" no longer counts old fan zones.
- Growth on phones: labels and dates are no longer cut off, and the chart opens on the newest days.
- `firestore.rules` is the same as v8.2.

## New in v8.2: visit counting, the Growth screen, and fan zones removed

Built on v8.1; every v8.1 change is kept.

**Visit counting** (`js/track.js`, called from `js/app.js`): each step a visitor takes (home, restaurant page, search, filters and the table finder, booking form, time picked, request sent or failed, sold-out times, waitlist, Join us, My bookings, cancel, review, taps on call / map / menu, app install) is saved as one small anonymous record in the Firestore `events` collection. It holds the step, the Damascus date, page language, where the visit came from (direct, search, social, WhatsApp, campaign), phone or computer, and for some steps the restaurant, party size, days ahead or search words. No names, phone numbers, booking codes, cookies or IDs. Browsers that send Do Not Track / Global Privacy Control are not counted. Turn it all off with `TRACKING_ON = false` at the top of `js/track.js`. The privacy pages have a new "Visit counting" section.

**Growth screen** (admin side menu → Growth, `js/admin-stats.js`): visits and returning visits, online requests, requests accepted and past requests never answered, seated guests, no-show and guest-cancel rates, repeat diners (counts only, worked out in the browser from phone numbers that are never shown), rating, visits and requests per day, the booking funnel, a table per restaurant (page views, form opens, requests, conversion, accepted, unanswered, no-shows, sold-out times, calls), traffic sources, campaign links, language, device, top searches and searches with no result, booking hours, waitlist and Join us. Daily numbers download for Excel. A finished day is saved once as one summary in `stats_daily`, so the screen stays cheap to open; a button clears raw records older than 90 days (the totals stay).

**Campaign links:** add `?src=name` to a link (letters, digits, `_`, `-`), for example `taweltysy.com/?src=qr_askim` on a table QR code. `utm_source` / `utm_campaign` work too.

**Fan zones removed** (they were for the 2026 World Cup only). Code only; no data was deleted.
- Customer site: fan-zone venues are no longer listed, and the events picker, its texts and styles are gone. Old links to a fan zone open the home page. Old fan-zone bookings still open in My bookings, without the event name.
- Staff portal: the Events tab and the event picker in the booking sheet are gone. Staff of an old fan zone can still update its old bookings.
- Admin: "Kind of place" and "Category" are gone from the venue editor. An old fan-zone listing shows "Old fan zone, not shown" in the venue list and keeps its type when edited.
- Firestore rules: guest bookings and slots can no longer carry an event. The `restaurants/{id}/matches` lists can no longer be read or changed from the site (only from the Firebase console).
- Data you may want to clear yourself in the Firebase console, once you're sure: the fan-zone listing in `restaurants`, its `matches` sub-collection, its staff login (in `managers` and in Authentication), and its old bookings and slots. Nothing breaks if you keep them.

**Firestore rules:** anyone may add a checked visit record to `events`; only the admin can read or delete them; `stats_daily` is admin-only. The v8.1 last-booking rule is kept. Tested on a local Firestore: 50 of 50 checks pass (`_firebase/tests/events.test.mjs`).

**Putting v8.2 live:** upload all the files (step list under "Updating from v6 or v7" still applies), then publish `_firebase/firestore.rules`. Until the rules are published the site still works; visit records are just refused.

**Cost:** each counted step is one Firestore write (about 5 to 10 per visit). The free Firebase plan allows 20,000 writes a day, roughly 2,000 visits a day. Anyone could send fake visit records (the rules only check their shape), so treat visit numbers as a guide; booking figures come from the real reservations. Firebase App Check would block most fake records.

## New in v8.1: open past midnight

- Booking times run from the restaurant's opening time to its closing time, including after midnight (open 10 AM, close 2 AM: bookings from 10 AM to 2 AM).
- **Last booking** is at closing time unless changed to half an hour, 1 hour, 2 hours… before closing. Restaurants set it in the staff portal (Venue → Booking times). The admin can set it too (Venues → Hours and tables).
- Opening and closing hours are set by the admin only.
- A 1 AM booking is saved under its true calendar date and shown under the night it belongs to, with "(early Saturday)" next to it.
- Staff's "Today" stays on the same night until one hour after closing.
- Sign out has its own button in both portals: bottom of the side menu on laptops, top bar on phones.
- Restaurants with no last booking set used to stop 1 hour before closing. They now run to closing time.

**One change in Firebase:** publish `_firebase/firestore.rules` again (Firestore Database → Rules). It lets restaurants save their own last booking. Until then everything else works, and the admin can set it for them.

## New in v8: staff and admin redesign

Same logo, colours and fonts as the customer site.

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

In Firebase, publish the updated `_firebase/firestore.rules` (see v8.1 above).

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
