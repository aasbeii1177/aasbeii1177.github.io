// ── DAMASCUS TIME (UTC+3, no DST) ──
// Damascus is always UTC+3. We shift Date.now() by +3h, then read it with UTC
// methods, so the hour is Damascus time whatever the browser's own time zone is.
// Keep it this way: the site is tested from Canada but serves Syria.
export const damascusNow = () => new Date(Date.now() + 3 * 60 * 60 * 1000);
export const damascusDateStr = () => damascusNow().toISOString().split('T')[0];
export const damascusHour = () => damascusNow().getUTCHours();
export const damascusMinute = () => damascusNow().getUTCMinutes();
export const damascusSecond = () => damascusNow().getUTCSeconds();
export const damascusMinutes = () => damascusHour() * 60 + damascusMinute();

// "YYYY-MM-DD" → a Date at UTC noon, so formatting with timeZone:'UTC' never
// shifts the day, whatever time zone the browser is in.
export const dateFromStr = (dateStr) => new Date(dateStr + 'T12:00:00Z');

// "YYYY-MM-DD" + n days → "YYYY-MM-DD"
export const addDays = (dateStr, n) => {
    const d = dateFromStr(dateStr);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().split('T')[0];
};
