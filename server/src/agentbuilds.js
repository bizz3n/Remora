// The agent binaries this server hands out, and their fingerprints for auto-update.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const AGENT_DIR = path.resolve(process.env.AGENT_DIR || path.resolve(import.meta.dirname, '../../agent/dist'));

export const TARGETS = {
  'windows-amd64': { file: 'remora-agent-windows-amd64.exe', ext: '.exe' },
  'windows-arm64': { file: 'remora-agent-windows-arm64.exe', ext: '.exe' },
  'linux-amd64': { file: 'remora-agent-linux-amd64', ext: '' },
  'linux-arm64': { file: 'remora-agent-linux-arm64', ext: '' },
  'darwin-arm64': { file: 'remora-agent-darwin-arm64', ext: '' },
  'darwin-amd64': { file: 'remora-agent-darwin-amd64', ext: '' },
};

export const agentFile = (target) => TARGETS[target] && path.join(AGENT_DIR, TARGETS[target].file);

const cache = new Map(); // target -> { mtimeMs, size, sha256 }

/** SHA-256 and size of the current build for a target, or null if not built. Re-hashed when the file changes. */
export function buildInfo(target) {
  const file = agentFile(target);
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const c = cache.get(target);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c;
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const info = { mtimeMs: st.mtimeMs, size: st.size, sha256 };
  cache.set(target, info);
  return info;
}
