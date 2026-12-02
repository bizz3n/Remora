// Per-machine details reported by installed agents: desktop snapshots and system info.
import fs from 'node:fs';
import path from 'node:path';
import { db, dataDir, now } from './db.js';

export const SNAP_DIR = path.join(dataDir, 'snapshots');
fs.mkdirSync(SNAP_DIR, { recursive: true });

const MAX_SNAPSHOT = 1 << 20; // a 960x540 JPEG is typically 20-80 KB
export const snapshotFile = (id) => path.join(SNAP_DIR, `${String(id).replace(/[^A-Za-z0-9_-]/g, '')}.jpg`);

const ensureRow = db.prepare('INSERT OR IGNORE INTO machine_details (machine_id) VALUES (?)');

export function saveSnapshot(id, jpeg) {
  if (jpeg.length < 4 || jpeg.length > MAX_SNAPSHOT || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return false; // JPEG SOI
  const file = snapshotFile(id), tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, jpeg);
  fs.renameSync(tmp, file);
  ensureRow.run(id);
  const t = now();
  db.prepare('UPDATE machine_details SET snap_at=?, snap_taken_at=? WHERE machine_id=?').run(t, t, id);
  return true;
}

export function snapshotUnchanged(id) {
  db.prepare('UPDATE machine_details SET snap_at=? WHERE machine_id=? AND snap_taken_at IS NOT NULL').run(now(), id);
}

export function deleteSnapshot(id) { fs.rmSync(snapshotFile(id), { force: true }); }

// Only the fields the dashboard knows about, as short strings / finite numbers.
const STR = ['machine', 'os', 'locale', 'cpu', 'arch', 'manufacturer', 'model', 'product', 'serial', 'description',
  'privateIP', 'mac', 'timeZone', 'user', 'agentVersion'];
const NUM = ['osInstalled', 'cpuThreads', 'memTotalMB', 'memAvailMB', 'uptimeSec', 'idleSec'];
export function cleanInfo(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of STR) if (typeof raw[k] === 'string' && raw[k]) out[k] = raw[k].slice(0, 200);
  for (const k of NUM) if (Number.isFinite(raw[k])) out[k] = Math.trunc(raw[k]);
  if (typeof raw.localAdmin === 'boolean') out.localAdmin = raw.localAdmin;
  return out;
}

export function saveInfo(id, raw) {
  const info = cleanInfo(raw);
  ensureRow.run(id);
  const t = now();
  db.prepare('UPDATE machine_details SET info=?, info_at=?, idle_sec=?, presence_at=? WHERE machine_id=?')
    .run(JSON.stringify(info), t, info.idleSec ?? null, t, id);
  return info;
}

export function savePresence(id, idle) {
  ensureRow.run(id);
  db.prepare('UPDATE machine_details SET idle_sec=?, presence_at=? WHERE machine_id=?')
    .run(Number.isFinite(idle) ? Math.trunc(idle) : null, now(), id);
}

export function getDetails(id) {
  return db.prepare('SELECT * FROM machine_details WHERE machine_id=?').get(id) || null;
}

export function setLabels(id, { site, department, deviceType }) {
  ensureRow.run(id);
  const d = getDetails(id);
  db.prepare('UPDATE machine_details SET site=?, department=?, device_type=? WHERE machine_id=?').run(
    String(site ?? d.site).slice(0, 100), String(department ?? d.department).slice(0, 100),
    String(deviceType ?? d.device_type).slice(0, 100), id);
}
