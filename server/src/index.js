import http from 'node:http';
import crypto from 'node:crypto';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { db, now } from './db.js';
import * as A from './auth.js';
import { audit, listAudit } from './audit.js';
import { createRelay, isOnline, kickAgent, askAgent, viewersOf, agentVersionOf, agentTooOld, dropViewers, dropUserViewers } from './relay.js';
import { getDetails, setLabels, snapshotFile, deleteSnapshot } from './details.js';
import { accessOf, setAccess, canAccess, canAccessId, hasFullAccess } from './access.js';
import { AGENT_DIR, TARGETS, agentFile, buildInfo } from './agentbuilds.js';

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.resolve(import.meta.dirname, '../public');
const TLS = process.env.TLS_CERT && process.env.TLS_KEY;
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const BRAND = process.env.BRAND_NAME || 'Remora';
// Attended support codes: technicians pick how long each one stays valid.
const SUPPORT_CODE_HOURS = { default: 8, min: 1, max: 48 };
const SUPPORT_CODE_DIGITS = 8;

// ---------- bootstrap first admin ----------
if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
  const pw = process.env.ADMIN_PASSWORD || A.randomToken(12);
  db.prepare("INSERT INTO users (username,pw_hash,role,created_at) VALUES ('admin',?,'admin',?)").run(A.hashPassword(pw), now());
  console.log(`\n  First run: created user "admin" with password: ${pw}\n  You will be asked to set up 2FA at first login.\n`);
}

// ---------- helpers ----------
const clientIp = (req) => (TRUST_PROXY && req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.socket.remoteAddress;
const publicUrl = (req) => process.env.PUBLIC_URL?.replace(/\/$/, '') ||
  `${TLS || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https') ? 'https' : 'http'}://${req.headers.host}`;
const secureCookie = () => (TLS || process.env.PUBLIC_URL?.startsWith('https')) ? '; Secure' : '';

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => { throw new HttpError(400, msg); };

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'JSON required');
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new HttpError(413, 'Too large'); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { bad('Invalid JSON'); }
}
function sessionFrom(req) {
  return A.getSession(A.parseCookies(req.headers.cookie).rm_session);
}
function originOk(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}
function requireUser(req, { admin = false } = {}) {
  const s = sessionFrom(req);
  if (!s || !s.mfa_ok) throw new HttpError(401, 'Not signed in');
  if (admin && s.role !== 'admin') throw new HttpError(403, 'Admins only');
  return s;
}
const userOut = (u) => ({ id: u.id, username: u.username, role: u.role, totpEnabled: !!u.totp_enabled, disabled: !!u.disabled, createdAt: u.created_at,
  access: accessOf(u.id) });
/** The machine row, if this user may reach it; 404 otherwise (so restricted users can't probe ids). */
function requireMachine(s, id) {
  const m = db.prepare('SELECT * FROM machines WHERE id=?').get(String(id));
  if (!m || !canAccess(s, m)) throw new HttpError(404, 'Not found');
  return m;
}

// ---------- agent binaries ----------
const MAGIC = Buffer.from('RMCFG001');
/** Stream the agent binary with an appended config trailer: [json][u32 len][magic]. */
function sendAgent(res, target, config, downloadName) {
  const t = TARGETS[target];
  if (!t) throw new HttpError(400, 'Unknown platform');
  const file = path.join(AGENT_DIR, t.file);
  if (!fs.existsSync(file)) throw new HttpError(404, `Agent for ${target} has not been built yet.`);
  // Windows: config is appended to the .exe so the client can just double-click it.
  // macOS/Linux: the binary is served as-is (appending would break the macOS code signature);
  // the config is passed as command-line arguments in the copy-paste command instead.
  const cfg = target.startsWith('windows') ? Buffer.from(JSON.stringify(config)) : null;
  const len = Buffer.alloc(4);
  if (cfg) len.writeUInt32LE(cfg.length);
  const size = fs.statSync(file).size + (cfg ? cfg.length + 4 + MAGIC.length : 0);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="${downloadName}${t.ext}"`,
  });
  const rs = fs.createReadStream(file);
  rs.on('end', () => res.end(cfg ? Buffer.concat([cfg, len, MAGIC]) : undefined));
  rs.pipe(res, { end: false });
}
const availableTargets = () => Object.entries(TARGETS).filter(([, t]) => fs.existsSync(path.join(AGENT_DIR, t.file))).map(([k]) => k);

// ---------- support codes ----------
function newCode() {
  for (let i = 0; i < 20; i++) {
    const code = String(crypto.randomInt(0, 10 ** SUPPORT_CODE_DIGITS)).padStart(SUPPORT_CODE_DIGITS, '0');
    if (!db.prepare("SELECT 1 FROM support_sessions WHERE code=? AND status='waiting' AND expires_at>?").get(code, now())) {
      db.prepare('DELETE FROM support_sessions WHERE code=?').run(code);
      return code;
    }
  }
  throw new Error('could not allocate code');
}
const joinAttempts = new Map();

// ---------- routes ----------
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });

route('POST', '/api/login', async (req, res) => {
  const { username = '', password = '' } = await readJson(req);
  const ip = clientIp(req);
  const u = db.prepare('SELECT * FROM users WHERE username=?').get(String(username));
  // A browser that already signed in fully as this user is limited on its own, so wrong
  // guesses from elsewhere can't lock the real user out.
  const device = A.parseCookies(req.headers.cookie).rm_device;
  const trusted = !!u && !!device && A.deviceUserId(device) === u.id;
  const keys = [`ip:${A.ipKey(ip)}`, trusted ? `dev:${A.sha256(device)}` : `u:${String(username).toLowerCase()}`];
  if (keys.some(A.rateLimited)) { audit(null, 'login.rate_limited', { target: String(username).slice(0, 64), ip }); throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.'); }
  const ok = A.verifyPassword(String(password), u?.pw_hash || A.DUMMY_HASH) && u && !u.disabled;
  if (!ok) {
    keys.forEach(A.recordFailure);
    audit(null, 'login.failed', { target: String(username).slice(0, 64), ip });
    throw new HttpError(401, 'Wrong username or password.');
  }
  const token = A.createSession(u.id, ip);
  audit(u, 'login.password_ok', { ip });
  json(res, 200, { next: u.totp_enabled ? 'mfa-verify' : 'mfa-setup' },
    { 'Set-Cookie': `rm_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${secureCookie()}` });
});

route('POST', '/api/logout', async (req, res) => {
  const t = A.parseCookies(req.headers.cookie).rm_session;
  const s = sessionFrom(req);
  if (t) A.destroySession(t);
  if (s) audit(s, 'logout', { ip: clientIp(req) });
  json(res, 200, { ok: true }, { 'Set-Cookie': `rm_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie()}` });
});

route('GET', '/api/me', async (req, res) => {
  const s = sessionFrom(req);
  if (!s) return json(res, 200, { user: null, brand: BRAND });
  json(res, 200, { brand: BRAND, user: { id: s.id, username: s.username, role: s.role }, mfa: s.mfa_ok ? 'ok' : s.totp_enabled ? 'verify' : 'setup' });
});

route('POST', '/api/mfa/setup', async (req, res) => {
  const s = sessionFrom(req);
  if (!s) throw new HttpError(401, 'Not signed in');
  if (s.totp_enabled) throw new HttpError(409, '2FA is already set up.');
  const secret = A.newTotpSecret();
  db.prepare('UPDATE users SET totp_secret=? WHERE id=?').run(secret, s.id);
  const uri = `otpauth://totp/${encodeURIComponent(BRAND)}:${encodeURIComponent(s.username)}?secret=${secret}&issuer=${encodeURIComponent(BRAND)}`;
  json(res, 200, { secret, qr: await QRCode.toDataURL(uri, { margin: 1, width: 220 }) });
});

route('POST', '/api/mfa/verify', async (req, res) => {
  const s = sessionFrom(req);
  if (!s) throw new HttpError(401, 'Not signed in');
  const { code } = await readJson(req);
  const ip = clientIp(req);
  const key = `mfa:${s.id}`;
  if (A.rateLimited(key)) throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(s.id);
  if (!u.totp_secret) bad('Set up 2FA first.');
  const step = A.checkTotp(u.totp_secret, code, u.totp_last_step);
  if (!step) { A.recordFailure(key); audit(u, 'mfa.failed', { ip }); throw new HttpError(401, 'That code is not valid.'); }
  A.clearFailures(key);
  db.prepare('UPDATE users SET totp_enabled=1, totp_last_step=? WHERE id=?').run(step, u.id);
  A.markMfa(s.token_hash);
  audit(u, u.totp_enabled ? 'login.success' : 'mfa.enrolled', { ip });
  const headers = {};
  if (A.deviceUserId(A.parseCookies(req.headers.cookie).rm_device) !== u.id) {
    headers['Set-Cookie'] = `rm_device=${A.createDevice(u.id)}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${A.DEVICE_COOKIE_MAX_AGE}${secureCookie()}`;
  }
  json(res, 200, { ok: true }, headers);
});

route('POST', '/api/me/password', async (req, res) => {
  const s = requireUser(req);
  const { current, next } = await readJson(req);
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(s.id);
  if (!A.verifyPassword(String(current || ''), u.pw_hash)) throw new HttpError(401, 'Current password is wrong.');
  const err = A.validatePassword(next); if (err) bad(err);
  db.prepare('UPDATE users SET pw_hash=? WHERE id=?').run(A.hashPassword(next), u.id);
  db.prepare('DELETE FROM auth_sessions WHERE user_id=? AND token_hash<>?').run(u.id, s.token_hash); // sign out everywhere else
  audit(s, 'user.password_changed', { target: u.username, ip: clientIp(req) });
  json(res, 200, { ok: true });
});

// ----- machines -----
route('GET', '/api/machines', async (req, res) => {
  const s = requireUser(req);
  const acc = accessOf(s.id);
  const rows = db.prepare(`SELECT m.*, s.code, s.label, d.snap_taken_at, d.idle_sec, d.presence_at FROM machines m
    LEFT JOIN support_sessions s ON s.machine_id = m.id LEFT JOIN machine_details d ON d.machine_id = m.id
    ORDER BY m.kind DESC, m.group_name, m.name COLLATE NOCASE`).all();
  json(res, 200, rows
    .filter((m) => canAccess(s, m, acc))
    .map((m) => ({ id: m.id, name: m.name, hostname: m.hostname, os: m.os, user: m.username, kind: m.kind, group: m.group_name,
      lastSeen: m.last_seen, ip: m.last_ip, online: isOnline(m.id), code: m.code, snapAt: m.snap_taken_at || null }))
    .filter((m) => m.kind === 'unattended' || m.online));
});
route('PATCH', '/api/machines/:id', async (req, res, p) => {
  const s = requireUser(req);
  const { name, group, site, department, deviceType } = await readJson(req);
  const m = requireMachine(s, p.id);
  if (group !== undefined && String(group) !== m.group_name && !hasFullAccess(s))
    throw new HttpError(403, 'Only admins and users with access to all computers can move a computer to another group.');
  db.prepare('UPDATE machines SET name=?, group_name=? WHERE id=?')
    .run(String(name ?? m.name).slice(0, 100) || m.name, String(group ?? m.group_name).slice(0, 100), m.id);
  if (m.kind === 'unattended' && [site, department, deviceType].some((v) => v !== undefined)) setLabels(m.id, { site, department, deviceType });
  audit(s, 'machine.updated', { target: m.id, ip: clientIp(req), detail: { name, group, site, department, deviceType } });
  json(res, 200, { ok: true });
});
// Details page: what the agent reported, the snapshot, and who has connected.
route('GET', '/api/machines/:id', async (req, res, p) => {
  const s = requireUser(req);
  const m = requireMachine(s, p.id);
  const d = getDetails(m.id);
  const last = db.prepare(`SELECT ts, username FROM audit WHERE action='session.view_start' AND target=? ORDER BY ts DESC LIMIT 1`).get(m.id);
  let info = null; try { info = d?.info ? JSON.parse(d.info) : null; } catch {}
  json(res, 200, {
    id: m.id, name: m.name, kind: m.kind, group: m.group_name, hostname: m.hostname, os: m.os, user: m.username,
    online: isOnline(m.id), lastSeen: m.last_seen, publicIP: m.last_ip, created: m.created_at,
    site: d?.site || '', department: d?.department || '', deviceType: d?.device_type || '',
    info, infoAt: d?.info_at || null, idleSec: d?.idle_sec ?? null, presenceAt: d?.presence_at || null,
    snapAt: d?.snap_taken_at || null, snapCheckedAt: d?.snap_at || null,
    agentVersion: agentVersionOf(m.id), agentOutdated: agentTooOld(agentVersionOf(m.id)) && isOnline(m.id),
    connected: viewersOf(m.id), lastConnected: last ? { at: last.ts, by: last.username } : null,
  });
});
route('GET', '/api/machines/:id/snapshot', async (req, res, p) => {
  const s = requireUser(req);
  const m = requireMachine(s, p.id);
  const file = snapshotFile(m.id);
  if (!fs.existsSync(file)) throw new HttpError(404, 'No snapshot yet');
  // The URL carries the snapshot time (?t=), so the browser may keep it.
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
  fs.createReadStream(file).pipe(res);
});
route('POST', '/api/machines/:id/refresh', async (req, res, p) => {
  const s = requireUser(req);
  const { what = 'snapshot' } = await readJson(req).catch(() => ({}));
  const m = requireMachine(s, p.id);
  if (m.kind !== 'unattended') throw new HttpError(404, 'Not found');
  if (!['snapshot', 'info'].includes(what)) bad('Unknown refresh');
  const v = agentVersionOf(m.id);
  if (v && agentTooOld(v)) throw new HttpError(409, `${m.name} has an older agent (${v}) without snapshots. Download a new installer and run it on that computer once; after that it updates itself.`);
  if (!askAgent(m.id, what === 'snapshot' ? 'snapshot' : 'sysinfo-refresh')) throw new HttpError(409, `${m.name} is offline.`);
  if (what === 'snapshot') audit(s, 'machine.snapshot_requested', { target: m.id, ip: clientIp(req) });
  json(res, 200, { ok: true });
});
route('DELETE', '/api/machines/:id', async (req, res, p) => {
  const s = requireUser(req, { admin: true });
  const m = db.prepare('SELECT * FROM machines WHERE id=?').get(p.id);
  if (!m) throw new HttpError(404, 'Not found');
  const uninstall = new URL(req.url, 'http://x').searchParams.get('uninstall') === '1';
  kickAgent(m.id, uninstall);
  db.prepare('DELETE FROM machines WHERE id=?').run(m.id);
  deleteSnapshot(m.id);
  audit(s, 'machine.deleted', { target: `${m.id} (${m.name})`, ip: clientIp(req), detail: { uninstall } });
  json(res, 200, { ok: true });
});

// ----- attended support sessions -----
route('GET', '/api/sessions', async (req, res) => {
  const s = requireUser(req);
  const all = hasFullAccess(s); // restricted users see only the codes they created
  json(res, 200, db.prepare(`SELECT s.code, s.label, s.status, s.expires_at AS expiresAt, s.created_at AS createdAt, s.machine_id AS machineId, u.username AS createdBy
    FROM support_sessions s LEFT JOIN users u ON u.id = s.created_by WHERE s.status='waiting' AND s.expires_at > ? AND (? OR s.created_by = ?)
    ORDER BY s.created_at DESC`).all(now(), all ? 1 : 0, s.id));
});
route('POST', '/api/sessions', async (req, res) => {
  const s = requireUser(req);
  const { label = '', hours = SUPPORT_CODE_HOURS.default } = await readJson(req);
  const h = Number(hours);
  if (!Number.isInteger(h) || h < SUPPORT_CODE_HOURS.min || h > SUPPORT_CODE_HOURS.max) bad(`Hours must be a whole number from ${SUPPORT_CODE_HOURS.min} to ${SUPPORT_CODE_HOURS.max}.`);
  const code = newCode();
  const expiresAt = now() + h * 60 * 60 * 1000;
  db.prepare('INSERT INTO support_sessions (code,label,created_by,expires_at,created_at) VALUES (?,?,?,?,?)')
    .run(code, String(label).slice(0, 100), s.id, expiresAt, now());
  audit(s, 'join.code_created', { target: code, ip: clientIp(req), detail: { label, hours: h } });
  json(res, 200, { code, hours: h, expiresAt, joinUrl: `${publicUrl(req)}/join?code=${code}` });
});
route('DELETE', '/api/sessions/:code', async (req, res, p) => {
  const s = requireUser(req);
  const own = hasFullAccess(s) ? '' : ' AND created_by = ?';
  const r = db.prepare(`UPDATE support_sessions SET status='cancelled' WHERE code=? AND status='waiting'${own}`).run(...(own ? [p.code, s.id] : [p.code]));
  if (!r.changes) throw new HttpError(404, 'Not found');
  audit(s, 'join.code_cancelled', { target: p.code, ip: clientIp(req) });
  json(res, 200, { ok: true });
});

// Public: client checks a code, then downloads the agent with it embedded.
function checkJoin(req, code) {
  const key = `join:${A.ipKey(clientIp(req))}`;
  if (A.rateLimited(key)) throw new HttpError(429, 'Too many attempts. Try again later.');
  const sess = db.prepare("SELECT * FROM support_sessions WHERE code=? AND status='waiting' AND expires_at>?").get(String(code), now());
  if (!sess) { A.recordFailure(key); throw new HttpError(404, 'That code is not valid or has expired. Ask your technician for a new one.'); }
  return sess;
}
route('GET', '/api/join/:code', async (req, res, p) => {
  checkJoin(req, p.code);
  json(res, 200, { ok: true, server: publicUrl(req), platforms: availableTargets() });
});
route('GET', '/dl/join/:code/:target', async (req, res, p) => {
  checkJoin(req, p.code);
  audit(null, 'join.downloaded', { target: p.code, ip: clientIp(req), detail: p.target });
  sendAgent(res, p.target, { server: publicUrl(req), code: p.code }, `${BRAND}-Support-${p.code}`);
});

// ----- unattended installers -----
route('POST', '/api/installers', async (req, res) => {
  const s = requireUser(req, { admin: true });
  const { group = '', uses = 1, days = 7 } = await readJson(req);
  const token = A.randomToken(24);
  const u = Math.max(1, Math.min(1000, uses | 0)), d = Math.max(1, Math.min(90, days | 0));
  db.prepare('INSERT INTO install_tokens (token_hash,group_name,uses_left,expires_at,created_by,created_at) VALUES (?,?,?,?,?,?)')
    .run(A.sha256(token), String(group).slice(0, 100), u, now() + d * 86400000, s.id, now());
  audit(s, 'installer.created', { ip: clientIp(req), detail: { group, uses: u, days: d } });
  const base = publicUrl(req);
  const links = Object.fromEntries(availableTargets().map((t) => [t, `${base}/dl/install/${token}/${t}`]));
  json(res, 200, { token, server: base, links, expiresAt: now() + d * 86400000, uses: u });
});
route('GET', '/api/installers', async (req, res) => {
  requireUser(req, { admin: true });
  json(res, 200, db.prepare(`SELECT t.id, t.group_name AS "group", t.uses_left AS usesLeft, t.expires_at AS expiresAt, t.created_at AS createdAt, u.username AS createdBy
    FROM install_tokens t LEFT JOIN users u ON u.id=t.created_by WHERE t.expires_at > ? AND t.uses_left > 0 ORDER BY t.id DESC`).all(now()));
});
route('DELETE', '/api/installers/:id', async (req, res, p) => {
  const s = requireUser(req, { admin: true });
  db.prepare('DELETE FROM install_tokens WHERE id=?').run(Number(p.id));
  audit(s, 'installer.revoked', { target: p.id, ip: clientIp(req) });
  json(res, 200, { ok: true });
});
const validInstallToken = (token) =>
  db.prepare('SELECT * FROM install_tokens WHERE token_hash=? AND expires_at>? AND uses_left>0').get(A.sha256(String(token)), now());
route('GET', '/dl/install/:token/:target', async (req, res, p) => {
  const ip = clientIp(req);
  if (A.rateLimited(`dl:${A.ipKey(ip)}`)) throw new HttpError(429, 'Too many attempts.');
  if (!validInstallToken(p.token)) { A.recordFailure(`dl:${A.ipKey(ip)}`); throw new HttpError(404, 'This installer link has expired or was used up.'); }
  audit(null, 'installer.downloaded', { ip, detail: p.target });
  sendAgent(res, p.target, { server: publicUrl(req), installToken: p.token }, `${BRAND}-Agent`);
});
// Agent enrollment: exchange an install token for a per-machine key.
route('POST', '/api/agent/enroll', async (req, res) => {
  const ip = clientIp(req);
  if (A.rateLimited(`enroll:${A.ipKey(ip)}`)) throw new HttpError(429, 'Too many attempts.');
  const { token, hostname = '', os = '' } = await readJson(req);
  const t = validInstallToken(token);
  if (!t) { A.recordFailure(`enroll:${A.ipKey(ip)}`); audit(null, 'agent.enroll_failed', { ip }); throw new HttpError(403, 'Install token is invalid, expired or used up.'); }
  db.prepare('UPDATE install_tokens SET uses_left = uses_left - 1 WHERE id=?').run(t.id);
  const id = 'm-' + A.randomToken(9), key = A.randomToken(32);
  const name = String(hostname).slice(0, 100) || 'New machine';
  db.prepare(`INSERT INTO machines (id,name,hostname,os,kind,key_hash,group_name,last_ip,created_at) VALUES (?,?,?,?,'unattended',?,?,?,?)`)
    .run(id, name, String(hostname).slice(0, 100), String(os).slice(0, 100), A.sha256(key), t.group_name, ip, now());
  audit(null, 'agent.enrolled', { target: `${id} (${name})`, ip, detail: { os, group: t.group_name } });
  json(res, 200, { id, key });
});
// Agent auto-update: an installed agent downloads the current build for its platform with
// its machine key. It checks the SHA-256 it got over its authenticated connection before
// installing it (installers aren't code-signed, so this is what proves the file is ours).
route('GET', '/api/agent/update/:target', async (req, res, p) => {
  const ip = clientIp(req);
  if (A.rateLimited(`upd:${A.ipKey(ip)}`)) throw new HttpError(429, 'Too many attempts.');
  const id = String(req.headers['x-remora-machine'] || ''), key = String(req.headers['x-remora-key'] || '');
  const m = db.prepare("SELECT * FROM machines WHERE id=? AND kind='unattended'").get(id);
  const ok = m && m.key_hash && crypto.timingSafeEqual(Buffer.from(m.key_hash), Buffer.from(A.sha256(key)));
  if (!ok) { A.recordFailure(`upd:${A.ipKey(ip)}`); audit(null, 'agent.auth_failed', { target: id.slice(0, 64), ip, detail: 'update download' }); throw new HttpError(403, 'Unknown machine or bad key.'); }
  const info = buildInfo(p.target);
  if (!info) throw new HttpError(404, 'No build for that platform.');
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size, 'Cache-Control': 'no-store',
    'X-Remora-Sha256': info.sha256 });
  fs.createReadStream(agentFile(p.target)).pipe(res);
});

// ----- users (admin) -----
route('GET', '/api/users', async (req, res) => {
  requireUser(req, { admin: true });
  json(res, 200, db.prepare('SELECT * FROM users ORDER BY username').all().map(userOut));
});
route('POST', '/api/users', async (req, res) => {
  const s = requireUser(req, { admin: true });
  const { username, password, role, access } = await readJson(req);
  if (!/^[A-Za-z0-9._@-]{2,64}$/.test(String(username || ''))) bad('Username may use letters, numbers and . _ @ - (2 to 64 characters).');
  if (!['admin', 'technician'].includes(role)) bad('Role must be admin or technician.');
  const err = A.validatePassword(password); if (err) bad(err);
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) throw new HttpError(409, 'That username is taken.');
  const r = db.prepare('INSERT INTO users (username,pw_hash,role,created_at) VALUES (?,?,?,?)').run(username, A.hashPassword(password), role, now());
  if (access && role !== 'admin') setAccess(Number(r.lastInsertRowid), access);
  audit(s, 'user.created', { target: username, ip: clientIp(req), detail: { role, access: role === 'admin' ? 'all' : access ?? 'all' } });
  json(res, 200, { ok: true });
});
route('PATCH', '/api/users/:id', async (req, res, p) => {
  const s = requireUser(req, { admin: true });
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(Number(p.id));
  if (!u) throw new HttpError(404, 'Not found');
  const body = await readJson(req);
  const ip = clientIp(req);
  const self = u.id === s.id;
  if (body.role !== undefined) {
    if (!['admin', 'technician'].includes(body.role)) bad('Bad role');
    if (self && body.role !== 'admin') bad("You can't remove your own admin role.");
    db.prepare('UPDATE users SET role=? WHERE id=?').run(body.role, u.id);
    u.role = body.role;
    dropViewers(u.id, (machineId) => canAccessId({ id: u.id, role: u.role }, machineId)); // end views they lost
    audit(s, 'user.role_changed', { target: u.username, ip, detail: body.role });
  }
  if (body.disabled !== undefined) {
    if (self) bad("You can't disable yourself.");
    db.prepare('UPDATE users SET disabled=? WHERE id=?').run(body.disabled ? 1 : 0, u.id);
    if (body.disabled) { A.destroyUserSessions(u.id); dropUserViewers(u.id, 'account disabled'); }
    audit(s, body.disabled ? 'user.disabled' : 'user.enabled', { target: u.username, ip });
  }
  if (body.password !== undefined) {
    const err = A.validatePassword(body.password); if (err) bad(err);
    db.prepare('UPDATE users SET pw_hash=? WHERE id=?').run(A.hashPassword(body.password), u.id);
    if (!self) { A.destroyUserSessions(u.id); dropUserViewers(u.id, 'password reset'); }
    audit(s, 'user.password_reset', { target: u.username, ip });
  }
  if (body.access !== undefined) {
    setAccess(u.id, body.access || {});
    const acc = accessOf(u.id);
    dropViewers(u.id, (machineId) => canAccessId({ id: u.id, role: u.role }, machineId)); // end live sessions they lost
    audit(s, 'user.access_changed', { target: u.username, ip, detail: acc.all ? 'all computers' : { groups: acc.groups, machines: acc.machines } });
  }
  if (body.resetMfa) {
    db.prepare('UPDATE users SET totp_enabled=0, totp_secret=NULL, totp_last_step=0 WHERE id=?').run(u.id);
    A.destroyUserSessions(u.id);
    dropUserViewers(u.id, '2FA reset');
    audit(s, 'user.mfa_reset', { target: u.username, ip });
  }
  json(res, 200, { ok: true });
});
route('DELETE', '/api/users/:id', async (req, res, p) => {
  const s = requireUser(req, { admin: true });
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(Number(p.id));
  if (!u) throw new HttpError(404, 'Not found');
  if (u.id === s.id) bad("You can't delete yourself.");
  db.prepare('DELETE FROM users WHERE id=?').run(u.id);
  dropUserViewers(u.id, 'account deleted');
  audit(s, 'user.deleted', { target: u.username, ip: clientIp(req) });
  json(res, 200, { ok: true });
});

route('GET', '/api/audit', async (req, res) => {
  requireUser(req, { admin: true });
  const q = new URL(req.url, 'http://x').searchParams;
  json(res, 200, listAudit({ q: q.get('q') || '', before: Number(q.get('before')) || null, limit: Number(q.get('limit')) || 200 }));
});

// ---------- static files ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
function serveStatic(req, res, pathname) {
  if (pathname === '/' || pathname === '/join') pathname = pathname === '/' ? '/index.html' : '/join.html';
  const file = path.join(PUBLIC_DIR, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
  return true;
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

async function handler(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (TLS || process.env.PUBLIC_URL?.startsWith('https')) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  const { pathname } = new URL(req.url, 'http://x');
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD' && !originOk(req)) throw new HttpError(403, 'Bad origin');
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(pathname);
      if (m) return await r.fn(req, res, m.groups || {});
    }
    if (req.method === 'GET' && serveStatic(req, res, pathname)) return;
    throw new HttpError(404, 'Not found');
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
    else res.destroy();
  }
}

const server = TLS
  ? https.createServer({ cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) }, handler)
  : http.createServer(handler);

const handleUpgrade = createRelay({
  clientIp,
  canView: (user, machineId) => canAccessId(user, machineId),
  authenticateUpgrade(req) {
    if (!originOk(req)) return null;
    const s = sessionFrom(req);
    return s && s.mfa_ok ? { id: s.id, username: s.username, role: s.role } : null;
  },
});
server.on('upgrade', handleUpgrade);
setInterval(A.pruneSessions, 3600 * 1000).unref();

const HOST = process.env.HOST || '0.0.0.0';
server.listen(PORT, HOST, () => console.log(`${BRAND} server listening on ${TLS ? 'https' : 'http'}://${HOST}:${PORT}  (agents from ${AGENT_DIR})`));
