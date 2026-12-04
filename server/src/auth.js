import crypto from 'node:crypto';
import { db, now } from './db.js';

// ---- passwords (scrypt) ----
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
export function verifyPassword(pw, stored) {
  const [alg, salt, key] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(key, 'base64');
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'base64'), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, got);
}
// Used to keep timing similar when the username does not exist.
export const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex'));

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'Password must be at least 10 characters.';
  if (pw.length > 200) return 'Password is too long.';
  return null;
}

// ---- tokens ----
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---- TOTP (RFC 6238, SHA1, 30s, 6 digits) ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(s) {
  let bits = 0, value = 0; const out = [];
  for (const c of s.replace(/=+$/, '').toUpperCase()) {
    const i = B32.indexOf(c); if (i < 0) continue;
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));
export function totpAt(secret, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1e6).padStart(6, '0');
}
/** Returns the matched time step, or 0 if invalid or replayed. */
export function checkTotp(secret, code, lastStep = 0) {
  code = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return 0;
  const cur = Math.floor(now() / 30000);
  for (const s of [cur - 1, cur, cur + 1]) {
    if (s <= lastStep) continue; // block reuse of a code already accepted
    const a = Buffer.from(totpAt(secret, s)), b = Buffer.from(code);
    if (crypto.timingSafeEqual(a, b)) return s;
  }
  return 0;
}

// ---- login sessions ----
const SESSION_MS = 12 * 3600 * 1000;
export function createSession(userId, ip) {
  const token = randomToken();
  db.prepare('INSERT INTO auth_sessions (token_hash,user_id,mfa_ok,expires_at,ip) VALUES (?,?,0,?,?)')
    .run(sha256(token), userId, now() + SESSION_MS, ip);
  return token;
}
export function getSession(token) {
  if (!token) return null;
  const row = db.prepare(`SELECT s.token_hash, s.mfa_ok, s.expires_at, u.id, u.username, u.role, u.totp_enabled, u.disabled
    FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`).get(sha256(token));
  if (!row || row.expires_at < now() || row.disabled) return null;
  return row;
}
export const markMfa = (tokenHash) => db.prepare('UPDATE auth_sessions SET mfa_ok=1 WHERE token_hash=?').run(tokenHash);
export const destroySession = (token) => db.prepare('DELETE FROM auth_sessions WHERE token_hash=?').run(sha256(token));
export const destroyUserSessions = (userId) => db.prepare('DELETE FROM auth_sessions WHERE user_id=?').run(userId);
export const pruneSessions = () => {
  db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').run(now());
  db.prepare('DELETE FROM trusted_devices WHERE expires_at < ?').run(now());
  pruneAttempts();
};

// ---- trusted devices ----
// A browser that completed a full sign-in (password + 2FA) gets a long-lived device cookie.
// Wrong passwords from elsewhere lock the account only for browsers without one, so nobody
// can keep a technician locked out by guessing on purpose.
const DEVICE_MS = 90 * 86400 * 1000;
export function createDevice(userId) {
  const token = randomToken();
  db.prepare('INSERT INTO trusted_devices (token_hash,user_id,expires_at) VALUES (?,?,?)').run(sha256(token), userId, now() + DEVICE_MS);
  return token;
}
/** The user id this device cookie belongs to, or null. */
export function deviceUserId(token) {
  if (!token) return null;
  const r = db.prepare('SELECT user_id FROM trusted_devices WHERE token_hash=? AND expires_at>?').get(sha256(token), now());
  return r ? r.user_id : null;
}
export const DEVICE_COOKIE_MAX_AGE = DEVICE_MS / 1000;

// ---- login rate limiting (in memory) ----
const attempts = new Map(); // key -> {n, until}
export function rateLimited(key) {
  const a = attempts.get(key);
  return a && a.until > now() && a.n >= 5;
}
export function recordFailure(key) {
  const a = attempts.get(key);
  if (!a || a.until < now()) attempts.set(key, { n: 1, until: now() + 15 * 60 * 1000 });
  else a.n++;
}
export const clearFailures = (key) => attempts.delete(key);
function pruneAttempts() { for (const [k, a] of attempts) if (a.until < now()) attempts.delete(k); }

/** Rate-limit key for an address. IPv6 is grouped by /64, since one user usually has a whole /64. */
export function ipKey(ip = '') {
  ip = String(ip).replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.split('%')[0].split('::');
  const h = head ? head.split(':') : [], t = ip.includes('::') && tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16)).join(':') + '::/64';
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
