// Runs before the English page draws. Arabic-speaking visitors go to the Arabic
// page; someone who picked a language with the switch keeps their choice.
// To make Arabic the default for everyone, change DEFAULT_LANG to 'ar'.
(function () {
    var DEFAULT_LANG = 'browser'; // 'browser', 'ar' or 'en'
    try {
        if (document.documentElement.lang === 'ar') return;
        var saved = localStorage.getItem('tawelty_lang');
        var wantAr = saved
            ? saved === 'ar'
            : (DEFAULT_LANG === 'ar' || (DEFAULT_LANG === 'browser' && /^ar\b/i.test(navigator.language || '')));
        if (wantAr) location.replace('index_ar.html' + location.search + location.hash);
    } catch (e) { /* storage blocked: stay on this page */ }
})();
