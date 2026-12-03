// WebSocket relay between agents (client PCs) and viewers (technician browsers).
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { db, now } from './db.js';
import { audit } from './audit.js';
import { sha256, randomToken, rateLimited, recordFailure, ipKey } from './auth.js';
import { TARGETS, buildInfo } from './agentbuilds.js';
import { saveSnapshot, snapshotUnchanged, saveInfo, savePresence } from './details.js';

const AGENT_MAX_MSG = 16 * 1024 * 1024;
const VIEWER_MAX_MSG = 256 * 1024; // file chunks are 48 KB
// Frames are deltas, so none may be dropped. Instead the agent's next frame waits (via the
// ack) until every viewer's socket has drained below this, which slows the agent to the
// slowest viewer's link and keeps lag low.
const VIEWER_DRAIN_LIMIT = 128 * 1024;
const QUALITY_PRESETS = ['auto', 'high', 'balanced', 'low', 'minimal'];
const CHAT_MAX = 2000;          // characters per message
const CHAT_HISTORY = 50;        // messages a viewer gets when it connects
const CHAT_BURST = 20;          // messages per 10 s per sender before we drop

function cleanChat(text) {
  if (typeof text !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim().slice(0, CHAT_MAX);
}
function chatAllowed(holder) {
  const t = Date.now();
  holder.chatTimes = (holder.chatTimes || []).filter((x) => t - x < 10000);
  if (holder.chatTimes.length >= CHAT_BURST) return false;
  holder.chatTimes.push(t);
  return true;
}
const chatRow = (r) => ({ id: r.id, ts: r.ts, from: r.sender, name: r.name, text: r.text });

/** machineId -> live agent connection */
export const agents = new Map();

export const isOnline = (id) => agents.has(id);
let listCounter = 0;

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

export function createRelay({ authenticateUpgrade, clientIp, canView }) {
  const agentWss = new WebSocketServer({ noServer: true, maxPayload: AGENT_MAX_MSG });
  const viewerWss = new WebSocketServer({ noServer: true, maxPayload: VIEWER_MAX_MSG });

  // ---------------- agents ----------------
  agentWss.on('connection', (ws, req) => {
    const ip = clientIp(req);
    let agent = null;
    const helloTimer = setTimeout(() => ws.close(4001, 'hello timeout'), 10000);

    ws.on('message', (data, isBinary) => {
      if (!agent) {
        if (isBinary) return ws.close(4002, 'expected hello');
        clearTimeout(helloTimer);
        let msg; try { msg = JSON.parse(data); } catch { return ws.close(4002, 'bad json'); }
        agent = handleHello(ws, msg, ip);
        return;
      }
      if (isBinary) {
        if (data[0] === 0x46 /* 'F' */) return onFileChunk(agent, data);
        if (data[0] === 0x53 /* 'S' */) return onSnapshot(agent, data);
        return onFrame(agent, data);
      }
      let msg; try { msg = JSON.parse(data); } catch { return; }
      onAgentMessage(agent, msg);
    });
    ws.on('close', () => { clearTimeout(helloTimer); if (agent) onAgentClose(agent); });
    ws.on('error', () => {});
  });

  function handleHello(ws, msg, ip) {
    if (msg?.type !== 'hello') { ws.close(4002, 'expected hello'); return null; }
    const info = {
      hostname: String(msg.hostname || '').slice(0, 100),
      os: String(msg.os || '').slice(0, 100),
      username: String(msg.user || '').slice(0, 100),
    };
    let machine;
    if (msg.mode === 'unattended') {
      machine = db.prepare('SELECT * FROM machines WHERE id=? AND kind=?').get(String(msg.id || ''), 'unattended');
      const ok = machine && machine.key_hash &&
        crypto.timingSafeEqual(Buffer.from(machine.key_hash), Buffer.from(sha256(String(msg.key || ''))));
      if (!ok) {
        audit(null, 'agent.auth_failed', { target: String(msg.id || '').slice(0, 64), ip });
        send(ws, { type: 'error', fatal: true, message: 'Unknown machine or bad key. Re-install the agent.' });
        ws.close(4003, 'auth'); return null;
      }
    } else if (msg.mode === 'attended') {
      const code = String(msg.code || '');
      // Same limit as the join page, so codes can't be guessed by connecting as an agent.
      const rlKey = `join:${ipKey(ip)}`;
      if (rateLimited(rlKey)) {
        audit(null, 'join.rate_limited', { target: code.slice(0, 12), ip });
        send(ws, { type: 'error', fatal: true, message: 'Too many attempts. Try again in 15 minutes.' });
        ws.close(4029, 'rate limited'); return null;
      }
      const sess = db.prepare('SELECT * FROM support_sessions WHERE code=?').get(code);
      if (!sess || sess.status !== 'waiting' || sess.expires_at < now()) {
        recordFailure(rlKey);
        audit(null, 'join.rejected', { target: code.slice(0, 12), ip });
        send(ws, { type: 'error', fatal: true, message: 'This support code is not valid or has expired.' });
        ws.close(4003, 'code'); return null;
      }
      const id = 'a-' + randomToken(9);
      db.prepare(`INSERT INTO machines (id,name,hostname,os,username,kind,created_at) VALUES (?,?,?,?,?,'attended',?)`)
        .run(id, sess.label || info.hostname || 'Support session', info.hostname, info.os, info.username, now());
      db.prepare(`UPDATE support_sessions SET status='connected', machine_id=? WHERE code=?`).run(id, code);
      machine = db.prepare('SELECT * FROM machines WHERE id=?').get(id);
      audit(null, 'join.connected', { target: id, ip, detail: { code, hostname: info.hostname } });
    } else { ws.close(4002, 'mode'); return null; }

    // Replace any stale connection for the same machine.
    agents.get(machine.id)?.ws.close(4004, 'replaced');

    db.prepare('UPDATE machines SET hostname=?, os=?, username=?, last_seen=?, last_ip=? WHERE id=?')
      .run(info.hostname, info.os, info.username, now(), ip, machine.id);
    const agent = {
      ws, id: machine.id, kind: machine.kind, ip, version: String(msg.version || '').slice(0, 20),
      username: info.username,
      viewers: new Map(),          // viewerId -> viewer
      consented: new Set(),        // user ids allowed during this connection
      info: null, quality: null, streaming: false,
      transfers: new Map(),        // transfer id -> { viewer, dir, path, name, size }
      listReqs: new Map(),         // fs-list request id -> viewer
    };
    agents.set(machine.id, agent);
    send(ws, { type: 'welcome', id: machine.id, kind: machine.kind });
    offerUpdate(agent, msg);
    return agent;
  }

  function onFrame(agent, data) {
    const live = [...agent.viewers.values()].filter((v) => v.state === 'live');
    for (const v of live) v.ws.send(data, { binary: true });
    const started = Date.now();
    (function ackWhenDrained() {
      if (agent.ws.readyState !== 1) return;
      const busy = live.some((v) => v.ws.readyState === 1 && v.ws.bufferedAmount > VIEWER_DRAIN_LIMIT);
      if (busy && Date.now() - started < 15000) return setTimeout(ackWhenDrained, 15);
      send(agent.ws, { type: 'ack' });
    })();
  }

  // Installed agents that can update themselves report their platform and the SHA-256 of
  // their own executable. If this server has a different build for that platform, offer it.
  function offerUpdate(agent, hello) {
    if (agent.kind !== 'unattended' || hello.autoUpdate !== true) return;
    const target = String(hello.platform || '');
    const build = String(hello.build || '').toLowerCase();
    if (!Object.hasOwn(TARGETS, target) || !/^[0-9a-f]{64}$/.test(build)) return;
    const info = buildInfo(target);
    if (!info || info.sha256 === build) return;
    agent.updateOffered = info.sha256;
    send(agent.ws, { type: 'update', sha256: info.sha256, size: info.size, path: `/api/agent/update/${target}` });
    audit(null, 'agent.update_offered', { target: agent.id, ip: agent.ip,
      detail: { from: build.slice(0, 12), to: info.sha256.slice(0, 12), version: String(hello.version || '').slice(0, 20) } });
  }

  function onAgentMessage(agent, msg) {
    if (msg.type === 'update-result' && agent.updateOffered) {
      audit(null, msg.ok ? 'agent.update_installed' : 'agent.update_failed', { target: agent.id, ip: agent.ip,
        detail: msg.ok ? { to: agent.updateOffered.slice(0, 12) } : String(msg.error || '').slice(0, 300) });
      agent.updateOffered = null;
      return;
    }
    if (msg.type === 'info') {
      agent.info = { width: msg.width | 0, height: msg.height | 0 };
      for (const v of agent.viewers.values()) if (v.state === 'live') send(v.ws, { type: 'info', ...agent.info });
    } else if (msg.type === 'consent') {
      const v = agent.viewers.get(msg.viewerId);
      if (!v) return;
      audit(v.user, msg.allowed ? 'session.consent_granted' : 'session.consent_denied', { target: agent.id, ip: agent.ip });
      if (msg.allowed) { agent.consented.add(v.user.id); goLive(agent, v); }
      else { send(v.ws, { type: 'status', state: 'denied' }); v.ws.close(1000, 'denied'); }
    } else if (msg.type === 'quality') {
      agent.quality = { level: String(msg.level).slice(0, 20), auto: !!msg.auto };
      for (const v of agent.viewers.values()) if (v.state === 'live') send(v.ws, { type: 'quality', ...agent.quality });
    } else if (msg.type === 'displays' && Array.isArray(msg.list)) {
      agent.displays = { type: 'displays', selected: msg.selected | 0,
        list: msg.list.slice(0, 16).map((d) => ({ x: d.x | 0, y: d.y | 0, w: d.w | 0, h: d.h | 0 })) };
      for (const v of agent.viewers.values()) if (v.state === 'live') send(v.ws, agent.displays);
    } else if (msg.type === 'fs-list-result') {
      const v = agent.listReqs.get(msg.req);
      agent.listReqs.delete(msg.req);
      if (v) send(v.ws, msg);
    } else if (['file-meta', 'file-ack', 'file-done', 'file-error'].includes(msg.type)) {
      const t = agent.transfers.get(msg.id);
      if (!t) return;
      send(t.viewer.ws, msg);
      if (msg.type === 'file-meta') t.size = msg.size;
      if (msg.type === 'file-ack' && msg.path) t.path = msg.path;
      if (msg.type === 'file-done' || msg.type === 'file-error') {
        agent.transfers.delete(msg.id);
        const ok = msg.type === 'file-done';
        audit(t.viewer.user, ok ? (t.dir === 'down' ? 'file.downloaded' : 'file.uploaded') : 'file.transfer_failed',
          { target: agent.id, ip: t.viewer.ip, detail: { path: msg.path || t.path, size: msg.size ?? t.size, ...(ok ? {} : { error: String(msg.message).slice(0, 200), direction: t.dir }) } });
      }
    } else if (msg.type === 'chat') {
      const text = cleanChat(msg.text);
      if (!text || !chatAllowed(agent)) return;
      const name = agent.username ? agent.username.replace(/^.*\\/, '') : 'User';
      const r = db.prepare(`INSERT INTO chat_messages (machine_id, ts, sender, name, text) VALUES (?,?,'user',?,?)`).run(agent.id, now(), name, text);
      const out = { type: 'chat', ...chatRow({ id: Number(r.lastInsertRowid), ts: now(), sender: 'user', name, text }) };
      for (const v of agent.viewers.values()) if (v.state === 'live') send(v.ws, out);
    } else if (msg.type === 'chat-undelivered') {
      const out = { type: 'chat-note', text: `Your message could not be shown: ${String(msg.reason || 'unknown reason').slice(0, 300)}` };
      for (const v of agent.viewers.values()) if (v.state === 'live') send(v.ws, out);
    } else if (msg.type === 'ping') {
      db.prepare('UPDATE machines SET last_seen=? WHERE id=?').run(now(), agent.id);
    } else if (agent.kind !== 'unattended') {
      // details below are only kept for installed computers
    } else if (msg.type === 'sysinfo') {
      const info = saveInfo(agent.id, msg.info);
      if (info.user !== undefined) { db.prepare('UPDATE machines SET username=? WHERE id=?').run(info.user, agent.id); agent.username = String(info.user || ''); }
    } else if (msg.type === 'presence') {
      savePresence(agent.id, msg.idle);
      agent.username = String(msg.user ?? '').slice(0, 100);
      db.prepare('UPDATE machines SET username=?, last_seen=? WHERE id=?').run(agent.username, now(), agent.id);
    } else if (msg.type === 'snapshot-unchanged') {
      snapshotUnchanged(agent.id);
    }
  }

  function onSnapshot(agent, data) {
    if (agent.kind !== 'unattended') return;
    const t = Date.now();
    if (agent.lastSnap && t - agent.lastSnap < 5000) return; // at most one every 5 s
    agent.lastSnap = t;
    saveSnapshot(agent.id, data.subarray(1));
  }

  function onFileChunk(agent, data) {
    const t = agent.transfers.get(data.subarray(1, 9).toString('latin1'));
    if (t && t.dir === 'down' && t.viewer.ws.readyState === 1) t.viewer.ws.send(data, { binary: true });
  }

  function onAgentClose(agent) {
    if (agents.get(agent.id) !== agent) return;
    agents.delete(agent.id);
    db.prepare('UPDATE machines SET last_seen=? WHERE id=?').run(now(), agent.id);
    for (const v of agent.viewers.values()) { send(v.ws, { type: 'status', state: 'offline' }); v.ws.close(1000, 'agent offline'); }
    if (agent.kind === 'attended') {
      db.prepare(`UPDATE support_sessions SET status='ended' WHERE machine_id=?`).run(agent.id);
      audit(null, 'join.ended', { target: agent.id });
    }
  }

  function updateStreaming(agent) {
    const want = [...agent.viewers.values()].some((v) => v.state === 'live');
    if (want !== agent.streaming) { agent.streaming = want; send(agent.ws, { type: 'stream', on: want }); }
  }

  function goLive(agent, v) {
    v.state = 'live';
    send(v.ws, { type: 'status', state: 'live', control: v.control });
    if (agent.info) send(v.ws, { type: 'info', ...agent.info });
    if (agent.quality) send(v.ws, { type: 'quality', ...agent.quality });
    if (agent.displays) send(v.ws, agent.displays);
    const history = db.prepare('SELECT * FROM chat_messages WHERE machine_id=? ORDER BY id DESC LIMIT ?').all(agent.id, CHAT_HISTORY).reverse();
    send(v.ws, { type: 'chat-history', supported: agentHasChat(agent.version), list: history.map(chatRow) });
    updateStreaming(agent);
    send(agent.ws, { type: 'keyframe' }); // the new viewer needs a full picture
    send(agent.ws, { type: 'viewers', list: viewerList(agent) });
    audit(v.user, 'session.view_start', { target: agent.id, ip: v.ip });
  }

  const viewerList = (agent) => [...agent.viewers.values()].filter((v) => v.state === 'live').map((v) => v.user.username);

  // ---------------- viewers ----------------
  viewerWss.on('connection', (ws, req, user, machineId) => {
    const agent = agents.get(machineId);
    if (!agent) { send(ws, { type: 'status', state: 'offline' }); return ws.close(1000, 'offline'); }
    const v = { id: randomToken(8), ws, user, ip: clientIp(req), state: 'pending', control: false, since: now() };
    agent.viewers.set(v.id, v);

    if (agent.kind === 'attended' && !agent.consented.has(user.id)) {
      v.state = 'waiting';
      send(ws, { type: 'status', state: 'waiting-consent' });
      send(agent.ws, { type: 'request', viewerId: v.id, technician: user.username });
      audit(user, 'session.consent_requested', { target: machineId, ip: v.ip });
    } else goLive(agent, v);

    ws.on('message', (data, isBinary) => {
      if (v.state !== 'live') return;
      if (isBinary) { // upload chunk: 'F' | id | data
        const t = data[0] === 0x46 && agent.transfers.get(data.subarray(1, 9).toString('latin1'));
        if (t && t.viewer === v && t.dir === 'up') agent.ws.send(data, { binary: true });
        return;
      }
      let msg; try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'control') {
        v.control = !!msg.on;
        audit(user, v.control ? 'session.control_on' : 'session.control_off', { target: machineId, ip: v.ip });
        send(ws, { type: 'status', state: 'live', control: v.control });
      } else if (msg.type === 'input' && v.control) {
        const input = sanitizeInput(msg);
        if (input) send(agent.ws, input);
      } else if (msg.type === 'display' && Number.isInteger(msg.index) && msg.index >= -1 && msg.index < 16) {
        send(agent.ws, { type: 'display', index: msg.index });
      } else if (msg.type === 'fs-list') {
        const req = ++listCounter;
        agent.listReqs.set(req, v);
        send(agent.ws, { type: 'fs-list', req, path: String(msg.path ?? '').slice(0, 4096) });
      } else if ((msg.type === 'file-get' || msg.type === 'file-put') && /^[A-Za-z0-9]{8}$/.test(msg.id) && !agent.transfers.has(msg.id)) {
        const dir = msg.type === 'file-get' ? 'down' : 'up';
        const t = { viewer: v, dir, path: String(msg.path ?? msg.dir ?? '').slice(0, 4096), name: String(msg.name ?? '').slice(0, 255), size: Number(msg.size) || 0 };
        agent.transfers.set(msg.id, t);
        if (dir === 'down') send(agent.ws, { type: 'file-get', id: msg.id, path: t.path });
        else send(agent.ws, { type: 'file-put', id: msg.id, dir: t.path, name: t.name, size: t.size });
        audit(user, dir === 'down' ? 'file.download_started' : 'file.upload_started', { target: machineId, ip: v.ip, detail: dir === 'down' ? { path: t.path } : { folder: t.path, name: t.name, size: t.size } });
      } else if (msg.type === 'file-ack' || msg.type === 'file-cancel') {
        const t = agent.transfers.get(msg.id);
        if (t && t.viewer === v) {
          send(agent.ws, { type: msg.type, id: msg.id, n: Number(msg.n) || 0 });
          if (msg.type === 'file-cancel') agent.transfers.delete(msg.id);
        }
      } else if (msg.type === 'chat') {
        const text = cleanChat(msg.text);
        if (!text) return;
        if (!agentHasChat(agent.version)) return send(ws, { type: 'chat-note', text: `This computer's Remora agent (${agent.version || 'unknown version'}) is too old for chat. Windows computers update themselves within a few minutes of reconnecting; others need the new installer.` });
        if (!chatAllowed(v)) return send(ws, { type: 'chat-note', text: 'Slow down: too many messages in a few seconds.' });
        const ts = now();
        const r = db.prepare(`INSERT INTO chat_messages (machine_id, ts, sender, user_id, name, text) VALUES (?,?,'tech',?,?,?)`).run(machineId, ts, user.id, user.username, text);
        const out = { type: 'chat', ...chatRow({ id: Number(r.lastInsertRowid), ts, sender: 'tech', name: user.username, text }) };
        for (const o of agent.viewers.values()) if (o.state === 'live') send(o.ws, out);
        send(agent.ws, { type: 'chat', from: user.username, text, ts });
        if (!v.chatted) { v.chatted = true; audit(user, 'session.chat', { target: machineId, ip: v.ip }); }
      } else if (msg.type === 'quality' && QUALITY_PRESETS.includes(msg.preset)) {
        send(agent.ws, { type: 'quality', preset: msg.preset });
      } else if (msg.type === 'refresh') {
        send(agent.ws, { type: 'keyframe' });
      } else if (msg.type === 'key-combo' && v.control && ['win', 'alttab', 'taskmgr', 'cad'].includes(msg.combo)) {
        send(agent.ws, { type: 'combo', combo: msg.combo });
        audit(user, 'session.key_combo', { target: machineId, detail: msg.combo });
      }
    });
    ws.on('close', () => {
      agent.viewers.delete(v.id);
      for (const [id, t] of agent.transfers) if (t.viewer === v) { send(agent.ws, { type: 'file-cancel', id }); agent.transfers.delete(id); }
      if (v.state === 'live') audit(user, 'session.view_end', { target: machineId, ip: v.ip, detail: { seconds: Math.round((now() - v.since) / 1000) } });
      if (v.state === 'waiting') send(agent.ws, { type: 'cancel', viewerId: v.id });
      updateStreaming(agent);
      send(agent.ws, { type: 'viewers', list: viewerList(agent) });
    });
    ws.on('error', () => {});
  });

  const clamp01 = (n) => Math.min(1, Math.max(0, Number(n) || 0));
  function sanitizeInput(m) {
    switch (m.kind) {
      case 'mm': return { type: 'input', kind: 'mm', x: clamp01(m.x), y: clamp01(m.y) };
      case 'md': case 'mu': return { type: 'input', kind: m.kind, x: clamp01(m.x), y: clamp01(m.y), b: [0, 1, 2].includes(m.b) ? m.b : 0 };
      case 'wheel': return { type: 'input', kind: 'wheel', dy: Math.max(-10, Math.min(10, Math.round(Number(m.dy) || 0))) };
      case 'kd': case 'ku':
        if (typeof m.code !== 'string' || !/^[A-Za-z0-9]{1,24}$/.test(m.code)) return null;
        return { type: 'input', kind: m.kind, code: m.code };
      case 'text':
        if (typeof m.text !== 'string' || m.text.length > 1000) return null;
        return { type: 'input', kind: 'text', text: m.text };
      default: return null;
    }
  }

  // Keepalive pings so dead TCP connections are noticed.
  setInterval(() => {
    for (const wss of [agentWss, viewerWss]) for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false; ws.ping();
    }
  }, 30000).unref();
  for (const wss of [agentWss, viewerWss]) wss.on('connection', (ws) => { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); });

  return function handleUpgrade(req, socket, head) {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/ws/agent') {
      agentWss.handleUpgrade(req, socket, head, (ws) => agentWss.emit('connection', ws, req));
    } else if (url.pathname === '/ws/view') {
      const user = authenticateUpgrade(req);
      const machineId = url.searchParams.get('machine') || '';
      if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
      if (!canView(user, machineId)) {
        audit(user, 'session.access_denied', { target: machineId.slice(0, 64), ip: clientIp(req) });
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy();
      }
      viewerWss.handleUpgrade(req, socket, head, (ws) => viewerWss.emit('connection', ws, req, user, machineId));
    } else socket.destroy();
  };
}

/** Disconnect an agent (e.g. when the machine is deleted). */
/** Send a request (snapshot, sysinfo-refresh) to an online agent. Returns false if offline. */
export function askAgent(id, type) {
  const a = agents.get(id);
  if (!a) return false;
  send(a.ws, { type });
  return true;
}

/** Agent version reported by an online agent ('' if offline or not reported). */
export const agentVersionOf = (id) => agents.get(id)?.version || '';

/** Snapshots, machine info and auto-update arrived in agent 0.2.0. */
export function agentTooOld(version) {
  const [a, b] = String(version || '0').split('.').map((n) => parseInt(n, 10) || 0);
  return a === 0 && b < 2;
}

/** Chat arrived in agent 0.3.0. */
export function agentHasChat(version) {
  const [a, b] = String(version || '0').split('.').map((n) => parseInt(n, 10) || 0);
  return a > 0 || b >= 3;
}

/** Close a user's live views of machines they may no longer reach. */
export function dropViewers(userId, stillAllowed) {
  for (const a of agents.values()) {
    if (stillAllowed(a.id)) continue;
    for (const v of a.viewers.values()) if (v.user.id === userId) { send(v.ws, { type: 'status', state: 'ended', reason: 'access removed' }); v.ws.close(4403, 'access removed'); }
  }
}

/** Close every live view (and pending consent request) a user has open, e.g. when they are disabled. */
export function dropUserViewers(userId, reason = 'signed out') {
  for (const a of agents.values()) {
    for (const v of a.viewers.values()) if (v.user.id === userId) { send(v.ws, { type: 'status', state: 'ended', reason }); v.ws.close(4401, reason); }
  }
}

/** Technicians currently viewing a machine. */
export function viewersOf(id) {
  const a = agents.get(id);
  return a ? [...a.viewers.values()].filter((v) => v.state === 'live').map((v) => v.user.username) : [];
}

export function kickAgent(id, uninstall = false) {
  const a = agents.get(id);
  if (!a) return;
  if (uninstall) send(a.ws, { type: 'uninstall' });
  a.ws.close(4005, 'removed');
}
