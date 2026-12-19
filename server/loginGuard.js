// Brute-force protection for the login endpoints (in-memory, resets on restart).
// Limits come from «Налаштування → Безпека» (settings key `security`); defaults:
//  - 5 wrong attempts from one IP within 15 min  → that IP is blocked for 15 min
//  - 10 wrong attempts for one login within 15 min → that login is blocked for 15 min
//  - at most 6 Telegram codes per user per hour
const db = require('./db');
const DEFAULTS = { ipAttempts: 5, userAttempts: 10, lockMin: 15, codesPerHour: 6, alertFailed: true, alertLock: true, alertNewIp: true, alertLogoutAll: true };
const clamp = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
function cfg() {
  let o = {};
  try { const r = db.prepare("SELECT value FROM settings WHERE key = 'security'").get(); if (r) o = JSON.parse(r.value) || {}; } catch (e) { /* defaults */ }
  return {
    ipAttempts: clamp(o.ipAttempts, 3, 50, DEFAULTS.ipAttempts),
    userAttempts: clamp(o.userAttempts, 3, 100, DEFAULTS.userAttempts),
    lockMin: clamp(o.lockMin, 1, 1440, DEFAULTS.lockMin),
    codesPerHour: clamp(o.codesPerHour, 1, 60, DEFAULTS.codesPerHour),
    alertFailed: o.alertFailed !== false, alertLock: o.alertLock !== false,
    alertNewIp: o.alertNewIp !== false, alertLogoutAll: o.alertLogoutAll !== false,
  };
}
const WINDOW = 15 * 60 * 1000;

const fails = new Map();   // key -> { n, first, lockedUntil }
const codes = new Map();   // userId -> [timestamps]

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of fails) if ((v.lockedUntil || 0) < now && now - v.first > WINDOW) fails.delete(k);
  for (const [k, v] of codes) { const keep = v.filter(t => now - t < 3600e3); keep.length ? codes.set(k, keep) : codes.delete(k); }
}, 60 * 1000).unref();

// Real client IP: the socket address; X-Forwarded-For / X-Real-IP are trusted only when the
// request comes from this machine (nginx on the same server) - otherwise a client could fake them.
function clientIp(req) {
  let remote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (remote === '127.0.0.1' || remote === '::1') {
    // nginx sets X-Real-IP itself (a client cannot fake it); in X-Forwarded-For only the LAST entry (added by the proxy) is trustworthy.
    const real = String(req.headers['x-real-ip'] || '').trim();
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(v => v.trim()).filter(Boolean);
    const x = (real || xff[xff.length - 1] || '').replace(/^::ffff:/, '');
    if (x) return x;
  }
  return remote || 'unknown';
}

function entry(key) {
  const now = Date.now();
  let e = fails.get(key);
  if (!e || (!e.lockedUntil || e.lockedUntil < now) && now - e.first > WINDOW) { e = { n: 0, first: now, lockedUntil: 0 }; fails.set(key, e); }
  return e;
}
function blockedFor(key) {
  const e = fails.get(key);
  return e && e.lockedUntil > Date.now() ? e.lockedUntil - Date.now() : 0;
}
// → ms the caller must wait, 0 if allowed
function check(ip, username) {
  return Math.max(blockedFor('ip:' + ip), username ? blockedFor('u:' + String(username).toLowerCase()) : 0);
}
// Records a wrong attempt. Returns { ipCount, locked } (locked = this attempt triggered a block).
function fail(ip, username) {
  const out = { ipCount: 0, locked: false };
  const c = cfg(), LOCK = c.lockMin * 60 * 1000;
  const ei = entry('ip:' + ip); ei.n++; out.ipCount = ei.n;
  if (ei.n >= c.ipAttempts && !(ei.lockedUntil > Date.now())) { ei.lockedUntil = Date.now() + LOCK; out.locked = true; }
  if (username) {
    const eu = entry('u:' + String(username).toLowerCase()); eu.n++;
    if (eu.n >= c.userAttempts && !(eu.lockedUntil > Date.now())) { eu.lockedUntil = Date.now() + LOCK; out.locked = true; }
  }
  return out;
}
function success(username) { if (username) fails.delete('u:' + String(username).toLowerCase()); }

// Telegram code requests per user
function codeAllowed(userId) {
  const now = Date.now();
  const arr = (codes.get(userId) || []).filter(t => now - t < 3600e3);
  codes.set(userId, arr);
  return arr.length < cfg().codesPerHour;
}
function codeSent(userId) { const a = codes.get(userId) || []; a.push(Date.now()); codes.set(userId, a); }

function lockMs() { return cfg().lockMin * 60 * 1000; }
function waitText(ms) {
  const m = Math.max(1, Math.ceil(ms / 60000));
  return `Забагато спроб. Спробуйте через ${m} хв.`;
}

module.exports = { clientIp, check, fail, success, codeAllowed, codeSent, waitText, lockMs, cfg };
