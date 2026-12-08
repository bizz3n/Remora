// Security behaviour: lockout abuse, support-code guessing from the agent side, and ending
// live sessions when a technician's account changes. Starts a real server on a free port.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { totpAt } from '../src/auth.js';

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_PW = 'admin-password-123';
let server, dataDir;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Each "browser" keeps its own cookies and can claim a client IP (the server trusts X-Forwarded-For here).
function browser(ip) {
  const jar = new Map();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  return {
    jar, ip, cookie,
    async api(method, url, body) {
      const r = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, cookie: cookie() },
        body: body === undefined ? undefined : JSON.stringify(body) });
      for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
      return { status: r.status, body: await r.json().catch(() => null) };
    },
  };
}
const code = (secret, offset = 0) => totpAt(secret, Math.floor(Date.now() / 30000) + offset);
const secrets = new Map();
let ben; // the admin's browser, signed in once (each 2FA code works only once)
async function signIn(b, username, password) {
  const r = await b.api('POST', '/api/login', { username, password });
  if (r.status !== 200) return r;
  if (r.body.next === 'mfa-setup') secrets.set(username, (await b.api('POST', '/api/mfa/setup')).body.secret);
  return b.api('POST', '/api/mfa/verify', { code: code(secrets.get(username)) });
}
function open(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const msgs = [];
    ws.on('message', (d, bin) => { if (!bin) msgs.push(JSON.parse(d)); });
    ws.once('open', () => resolve({ ws, msgs }));
    ws.once('unexpected-response', (_, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
}
const closed = (ws) => new Promise((r) => (ws.readyState === WebSocket.CLOSED ? r() : ws.once('close', (c) => r(c))));

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remora-sec-'));
  server = spawn(process.execPath, ['--no-warnings', 'src/index.js'], {
    cwd: path.resolve(import.meta.dirname, '..'), stdio: 'ignore',
    env: { ...process.env, PORT, HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: ADMIN_PW, TRUST_PROXY: '1', AGENT_DIR: dataDir },
  });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/api/me')).ok) return; } catch {} await sleep(100); }
  throw new Error('server did not start');
});
after(() => { server?.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); });

test('wrong guesses from elsewhere do not lock out a browser that signed in before', { timeout: 30000 }, async () => {
  ben = browser('10.0.0.1');
  assert.equal((await signIn(ben, 'admin', ADMIN_PW)).status, 200);
  assert.ok(ben.jar.get('rm_device'), 'gets a device cookie after a full sign-in');

  // An attacker spreads wrong guesses for "admin" over several addresses.
  for (let i = 0; i < 6; i++) await browser(`10.9.${i}.1`).api('POST', '/api/login', { username: 'admin', password: 'wrong-guess-123' });

  const fresh = browser('10.0.0.2');
  assert.equal((await fresh.api('POST', '/api/login', { username: 'admin', password: ADMIN_PW })).status, 429, 'a new browser is still limited');
  const again = browser('10.0.0.1'); again.jar.set('rm_device', ben.jar.get('rm_device')); // same browser, second tab
  assert.equal((await again.api('POST', '/api/login', { username: 'admin', password: ADMIN_PW })).status, 200, 'the trusted browser is not');

  // The trusted browser still gets its own limit.
  const trusted = browser('10.0.0.3'); trusted.jar.set('rm_device', ben.jar.get('rm_device'));
  for (let i = 0; i < 5; i++) await trusted.api('POST', '/api/login', { username: 'admin', password: 'wrong-guess-123' });
  assert.equal((await trusted.api('POST', '/api/login', { username: 'admin', password: ADMIN_PW })).status, 429);
});

test('support codes cannot be guessed by connecting as an agent', { timeout: 30000 }, async () => {
  const real = (await ben.api('POST', '/api/sessions', { label: 'customer' })).body.code;
  const hello = async (ip, c) => {
    const { ws, msgs } = await open(`ws://127.0.0.1:${PORT}/ws/agent`, { 'x-forwarded-for': ip });
    ws.send(JSON.stringify({ type: 'hello', mode: 'attended', code: c, hostname: 'x' }));
    const why = await closed(ws);
    return { why, msgs };
  };
  // IPv6 addresses in the same /64 share a limit.
  for (let i = 0; i < 5; i++) {
    const guess = String((Number(real) + 1 + i) % 1e8).padStart(8, '0');
    assert.equal((await hello(`2001:db8:1:2::${i + 1}`, guess)).why, 4003);
  }
  const r = await hello('2001:db8:1:2::99', real);
  assert.equal(r.why, 4029, 'the right code is refused once the address has been guessing');
  assert.match(r.msgs[0].message, /Too many attempts/);
  assert.equal((await ben.api('GET', '/api/join/' + real)).status, 200, 'the code is still waiting for the real customer');
});

test('support codes are 8 digits and last 8 hours unless the technician picks 1 to 48', async () => {
  const lasts = async (body) => {
    const before = Date.now();
    const r = await ben.api('POST', '/api/sessions', body);
    assert.equal(r.status, 200);
    assert.match(r.body.code, /^\d{8}$/);
    const s = (await ben.api('GET', '/api/sessions')).body.find((x) => x.code === r.body.code);
    return Math.round((s.expiresAt - before) / 60e3) / 60;
  };
  assert.equal(await lasts({ label: 'long day' }), 8);
  assert.equal(await lasts({ hours: 1 }), 1);
  assert.equal(await lasts({ hours: 48 }), 48);
  for (const hours of [0, 49, 2.5, 'x']) assert.equal((await ben.api('POST', '/api/sessions', { hours })).status, 400, `hours=${hours}`);
});

test('disabling, resetting or deleting a technician ends their open sessions', { timeout: 30000 }, async () => {
  const admin = ben;
  // An installed computer, connected with a fake agent.
  const inst = (await admin.api('POST', '/api/installers', { uses: 1 })).body;
  const enroll = await fetch(BASE + '/api/agent/enroll', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.2.50' },
    body: JSON.stringify({ token: inst.token, hostname: 'pc1', os: 'test' }) }).then((r) => r.json());
  const agent = await open(`ws://127.0.0.1:${PORT}/ws/agent`, { 'x-forwarded-for': '10.0.2.50' });
  agent.ws.send(JSON.stringify({ type: 'hello', mode: 'unattended', id: enroll.id, key: enroll.key, hostname: 'pc1' }));
  await sleep(200);

  const users = [];
  for (const name of ['tech1', 'tech2', 'tech3', 'tech4']) {
    assert.equal((await admin.api('POST', '/api/users', { username: name, password: 'tech-password-1', role: 'technician' })).status, 200);
    const b = browser('10.0.2.' + (10 + users.length));
    assert.equal((await signIn(b, name, 'tech-password-1')).status, 200);
    users.push({ name, b });
  }
  const list = (await admin.api('GET', '/api/users')).body;
  const idOf = (n) => list.find((u) => u.username === n).id;
  const view = async (b) => {
    const v = await open(`ws://127.0.0.1:${PORT}/ws/view?machine=${enroll.id}`, { cookie: b.cookie(), origin: BASE });
    await sleep(100);
    assert.equal(v.msgs.find((m) => m.type === 'status')?.state, 'live');
    return v;
  };
  const actions = [
    ['tech1', { disabled: true }],
    ['tech2', { password: 'new-password-123' }],
    ['tech3', { resetMfa: true }],
  ];
  for (const [name, patch] of actions) {
    const v = await view(users.find((u) => u.name === name).b);
    assert.equal((await admin.api('PATCH', `/api/users/${idOf(name)}`, patch)).status, 200);
    assert.equal(await Promise.race([closed(v.ws), sleep(2000).then(() => 'still open')]), 4401, `${Object.keys(patch)[0]} ends ${name}'s session`);
  }
  const v = await view(users.find((u) => u.name === 'tech4').b);
  assert.equal((await admin.api('DELETE', `/api/users/${idOf('tech4')}`)).status, 200);
  assert.equal(await Promise.race([closed(v.ws), sleep(2000).then(() => 'still open')]), 4401, 'deleting ends the session');

  // The admin's own view is untouched.
  const mine = await view(admin);
  assert.equal(mine.ws.readyState, WebSocket.OPEN);
  mine.ws.close(); agent.ws.close();
});
