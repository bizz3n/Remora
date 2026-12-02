// Which computers each user may reach. Admins, and users with "all computers", see every
// computer. Everyone else sees only computers in the groups and the single computers they
// were given, plus support sessions they started themselves. Every route and the live
// viewer go through canAccess(); the dashboard only hides what the server already refuses.
import { db } from './db.js';

// Migration: existing users keep seeing everything.
if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'access_all')) {
  db.exec('ALTER TABLE users ADD COLUMN access_all INTEGER NOT NULL DEFAULT 1');
}
db.exec(`CREATE TABLE IF NOT EXISTS user_access (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('group','machine')),
  value TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, value)
)`);

/** { all, groups: [...], machines: [...] } for a user id. */
export function accessOf(userId) {
  const u = db.prepare('SELECT role, access_all FROM users WHERE id=?').get(userId);
  if (!u) return { all: false, groups: [], machines: [] };
  const rows = db.prepare('SELECT kind, value FROM user_access WHERE user_id=? ORDER BY value COLLATE NOCASE').all(userId);
  return {
    all: u.role === 'admin' || !!u.access_all,
    groups: rows.filter((r) => r.kind === 'group').map((r) => r.value),
    machines: rows.filter((r) => r.kind === 'machine').map((r) => r.value),
  };
}

export function setAccess(userId, { all, groups = [], machines = [] }) {
  const clean = (list) => [...new Set((Array.isArray(list) ? list : []).map((v) => String(v).slice(0, 100)))].slice(0, 500);
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE users SET access_all=? WHERE id=?').run(all ? 1 : 0, userId);
    db.prepare('DELETE FROM user_access WHERE user_id=?').run(userId);
    const ins = db.prepare('INSERT INTO user_access (user_id, kind, value) VALUES (?,?,?)');
    for (const g of clean(groups)) ins.run(userId, 'group', g);
    for (const m of clean(machines)) ins.run(userId, 'machine', m);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/** Can this signed-in user ({ id, role }) reach this machine row? */
export function canAccess(user, machine, acc = accessOf(user.id)) {
  if (!user || !machine) return false;
  if (user.role === 'admin' || acc.all) return true;
  if (machine.kind === 'attended') { // a one-time support session: only whoever created its code
    return !!db.prepare('SELECT 1 FROM support_sessions WHERE machine_id=? AND created_by=?').get(machine.id, user.id);
  }
  return acc.machines.includes(machine.id) || acc.groups.some((g) => g.toLowerCase() === String(machine.group_name || '').toLowerCase());
}

export function canAccessId(user, machineId) {
  const m = db.prepare('SELECT id, kind, group_name FROM machines WHERE id=?').get(String(machineId));
  return canAccess(user, m);
}

export const hasFullAccess = (user) => user.role === 'admin' || accessOf(user.id).all;
