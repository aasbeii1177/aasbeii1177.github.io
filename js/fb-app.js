// Firebase setup for every Tawelty page.
// The SDK version lives in the four fb-*.js files: change it in all four together.
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

// This config is public by design. Your data is protected by the Firestore rules
// in _firebase/firestore.rules, not by hiding these values.
export const firebaseConfig = {
    apiKey: "AIzaSyCwphvl0-46YHHS-Vpvq4hpqZAxVNZamC8",
    authDomain: "tawelty-realtime.firebaseapp.com",
    projectId: "tawelty-realtime",
    storageBucket: "tawelty-realtime.firebasestorage.app",
    messagingSenderId: "127610217841",
    appId: "1:127610217841:web:9535aedf4a06c645c9c2d0"
};

export const app = initializeApp(firebaseConfig);
export { initializeApp };
export const db = getFirestore(app);

// The one admin account. The Firestore rules check the same address.
export const ADMIN_EMAIL = "admin@tawelty.com";
