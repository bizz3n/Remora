import { db, now } from './db.js';

const insert = db.prepare('INSERT INTO audit (ts,user_id,username,action,target,ip,detail) VALUES (?,?,?,?,?,?,?)');

/** Append an entry to the audit log. user may be null for agent/system events. */
export function audit(user, action, { target = null, ip = null, detail = null } = {}) {
  insert.run(now(), user?.id ?? null, user?.username ?? null, action, target, ip,
    detail == null ? null : typeof detail === 'string' ? detail : JSON.stringify(detail));
}

export function listAudit({ limit = 200, before = null, q = '' } = {}) {
  const where = [], args = [];
  if (before) { where.push('id < ?'); args.push(before); }
  if (q) { where.push('(action LIKE ? OR username LIKE ? OR target LIKE ? OR detail LIKE ?)'); args.push(...Array(4).fill(`%${q}%`)); }
  const sql = `SELECT * FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
  return db.prepare(sql).all(...args, Math.min(limit, 1000));
}
