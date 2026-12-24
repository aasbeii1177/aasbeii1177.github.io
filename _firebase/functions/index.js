// Tawelty push notifications. Runs on Firebase, not on the website.
// Deploy: see "New in v8.6" in the README. No passwords or keys live in this folder.
//
//   newBooking   a guest sends a booking request → every phone signed in for that
//                restaurant gets a notification. Repeats after 1 and 3 minutes if
//                nobody has answered.
//   deviceTest   staff press "Send a test" → that one device gets a test.
const { onDocumentCreated, onDocumentWritten } = require('firebase-functions/v2/firestore');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const { alertStaff, testDevice } = require('./notify');

initializeApp();
const deps = () => ({ db: getFirestore(), messaging: getMessaging(), wait: (ms) => new Promise(r => setTimeout(r, ms)), now: () => Date.now() });
const small = { memory: '256MiB', cpu: 'gcf_gen1', maxInstances: 20 };

exports.newBooking = onDocumentCreated({ document: 'reservations/{id}', timeoutSeconds: 300, ...small },
    (event) => event.data && alertStaff(event.params.id, event.data.data(), deps()));

exports.deviceTest = onDocumentWritten({ document: 'staff_devices/{id}', timeoutSeconds: 60, ...small },
    (event) => testDevice(event.data?.before?.data(), event.data?.after?.data(), deps()));
