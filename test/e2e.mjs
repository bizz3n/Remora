// End-to-end test on Linux: server + real agent on a virtual X11 display (Xvfb).
// Proves login + 2FA, installer download + enrollment, live screen view, real mouse and
// keyboard injection, attended consent (deny and allow), and the audit log.
//
// Run as root (the installer writes /opt/remora and /etc/remora):
//   node test/e2e.mjs [screenshot-dir]
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { totpAt } from '../server/src/auth.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const SHOTS = process.argv[2] || path.join(os.tmpdir(), 'remora-shots');
const PORT = 18080, BASE = `http://localhost:${PORT}`, DISPLAY = ':99';
const ADMIN_PW = 'correct-horse-battery';
fs.mkdirSync(SHOTS, { recursive: true });
const procs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`\n▶ ${s}`);
function run(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  p.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(`[${path.basename(cmd)}] ${d}`));
  p.stderr.on('data', (d) => process.env.VERBOSE && process.stdout.write(`[${path.basename(cmd)}] ${d}`));
  procs.push(p); return p;
}
async function waitFor(fn, what, ms = 15000) {
  const t = Date.now();
  while (Date.now() - t < ms) { try { const v = await fn(); if (v) return v; } catch {} await sleep(200); }
  throw new Error(`timed out waiting for ${what}`);
}
const ok = (cond, msg) => { if (!cond) throw new Error('FAILED: ' + msg); console.log('  ✓ ' + msg); };

let browser, target;
try {
  step('Start virtual display, a target app on it, and the server');
  run('Xvfb', [DISPLAY, '-screen', '0', '1280x800x24', '-nolisten', 'tcp']);
  await sleep(800);
  // The "client desktop": a browser window on the virtual display with a text box.
  target = await chromium.launch({ headless: false, env: { ...process.env, DISPLAY }, args: ['--window-position=0,0', '--window-size=1280,800', '--no-first-run'] });
  const tpage = await target.newPage({ viewport: null });
  await tpage.setContent(`<body style="font:24px sans-serif;background:#f3efe2;margin:0;padding:40px">
    <h1>Client desktop (Xvfb)</h1><p>Clicks: <b id=c>0</b></p>
    <textarea id=t style="width:600px;height:120px;font-size:24px"></textarea>
    <script>document.addEventListener('mousedown',()=>c.textContent=+c.textContent+1)</script></body>`);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-data-'));
  run('node', ['--no-warnings', 'src/index.js'], { cwd: path.join(ROOT, 'server'),
    env: { ...process.env, PORT, DATA_DIR: dataDir, ADMIN_PASSWORD: ADMIN_PW, AGENT_DIR: path.join(ROOT, 'agent/dist') } });
  await waitFor(() => fetch(BASE + '/api/me').then((r) => r.ok), 'server');

  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('  page error:', e.message));
  // Count screen data received by the technician's browser (viewers open in their own tab).
  const net = { bytes: 0, frames: 0, sizes: [] };
  ctx.on('page', (p) => p.on('websocket', (ws) => ws.on('framereceived', (f) => {
    if (typeof f.payload !== 'string') { net.bytes += f.payload.length; net.frames++; net.sizes.push(f.payload.length); }
  })));
  // Clicking Connect opens the viewer in a new tab.
  async function connect(from, button) {
    const [vp] = await Promise.all([from.context().waitForEvent('page'), button.click()]);
    vp.on('pageerror', (e) => console.log('  viewer page error:', e.message));
    await vp.waitForSelector('#v-viewer:not(.hidden)');
    return vp;
  }
  async function closeViewer(vp) {
    await Promise.all([vp.waitForEvent('close'), vp.click('#vw-close').catch(() => {})]);
  }
  const resetNet = () => { net.bytes = 0; net.frames = 0; net.sizes = []; };

  step('Sign in and enroll 2FA');
  await page.goto(BASE);
  await page.screenshot({ path: `${SHOTS}/01-login.png` });
  await page.fill('#f-login [name=username]', 'admin');
  await page.fill('#f-login [name=password]', ADMIN_PW);
  await page.click('#f-login button.primary');
  await page.waitForSelector('#mfa-secret:not(:empty)');
  await page.screenshot({ path: `${SHOTS}/02-2fa-setup.png` });
  const secret = (await page.textContent('#mfa-secret')).replace(/\s/g, '');
  await page.fill('#f-mfa-setup [name=code]', totpAt(secret, Math.floor(Date.now() / 30000)));
  await page.click('#f-mfa-setup button.primary');
  await page.waitForSelector('#v-app:not(.hidden)');
  ok(true, 'signed in with password + TOTP');

  step('Create an installer and install the agent');
  await page.click('[data-tab=installers]');
  await page.fill('#f-installer [name=group]', 'Acme Corp');
  await page.click('#f-installer button.primary');
  await page.waitForSelector('#new-installer:not(.hidden) .dl');
  await page.screenshot({ path: `${SHOTS}/03-installer.png`, fullPage: true });
  const cmd = await page.locator('#new-installer input[readonly]').first().inputValue();
  const url = cmd.match(/curl -fsSLo remora-agent "([^"]+)"/)[1];
  const token = cmd.match(/--token "([^"]+)"/)[1];
  const bin = path.join(os.tmpdir(), 'remora-agent-dl');
  fs.writeFileSync(bin, Buffer.from(await (await fetch(url)).arrayBuffer()), { mode: 0o755 });
  console.log(execFileSync(bin, ['install', '--server', BASE, '--token', token, '--insecure']).toString().trim());
  ok(fs.existsSync('/etc/remora/agent.json') && fs.existsSync('/etc/xdg/autostart/remora-agent.desktop'), 'installed config + autostart entry');
  const cst = fs.statSync('/etc/remora/agent.json');
  const remoraGid = execFileSync('getent', ['group', 'remora']).toString().split(':')[2];
  ok((cst.mode & 0o777) === 0o640 && String(cst.gid) === remoraGid.trim(), 'machine key readable only by root and the remora group');
  const reuse = await fetch(BASE + '/api/agent/enroll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, hostname: 'x' }) });
  ok(reuse.status === 403, 'single-use install token cannot be reused');
  const agentHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-home-'));
  fs.writeFileSync(path.join(agentHome, 'report-from-client.bin'), crypto.randomBytes(700 * 1024 + 123));
  // A stand-in for zenity: records the chat dialog it was asked to show and types a reply.
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-bin-'));
  const zenityLog = path.join(fakeBin, 'zenity.log');
  fs.writeFileSync(path.join(fakeBin, 'zenity'), `#!/bin/sh\nprintf '%s\\n' "$@" >> ${zenityLog}\necho "Thanks, the printer is in the hallway"\n`, { mode: 0o755 });
  run('/opt/remora/remora-agent', ['run', '--insecure'], { env: { ...process.env, DISPLAY, HOME: agentHome, PATH: `${fakeBin}:${process.env.PATH}` } });

  step('See the computer online and connect');
  await page.click('[data-tab=machines]');
  await page.waitForSelector('#m-rows .dot.on');
  await page.screenshot({ path: `${SHOTS}/04-computers.png` });
  ok(true, 'machine shows online in Acme Corp');
  resetNet();
  let vp = await connect(page, page.locator('#m-rows button[data-act=connect]'));
  await waitFor(() => vp.evaluate(() => document.querySelector('#vw-canvas').width > 100), 'first frame');
  await sleep(800);
  await vp.screenshot({ path: `${SHOTS}/05-viewer.png` });
  ok(true, 'live screen received from real X11 capture');
  const keyframe = net.sizes[0];
  console.log(`    first full picture: ${(keyframe / 1024).toFixed(1)} KB (1280x800, balanced)`);
  await sleep(1500); resetNet(); await sleep(3000);
  ok(net.bytes < 2000, `idle screen sends almost nothing (${net.bytes} bytes in 3 s)`);

  step('Control: click into the text box and type');
  await vp.check('#vw-control');
  await waitFor(async () => (await vp.textContent('#vw-status')) === 'Controlling', 'control on');
  const box = await tpage.evaluate(() => {
    const r = document.querySelector('#t').getBoundingClientRect();
    return { x: window.screenX + r.x + 40, y: window.screenY + (window.outerHeight - window.innerHeight) + r.y + 30 };
  });
  const cb = await vp.locator('#vw-canvas').boundingBox();
  resetNet();
  await vp.mouse.click(cb.x + (box.x / 1280) * cb.width, cb.y + (box.y / 800) * cb.height);
  // (keyboard.type doesn't hold Shift for capitals, so press Shift explicitly like a person would)
  await vp.keyboard.press('Shift+KeyH');
  await vp.keyboard.type('ello from remora');
  await vp.keyboard.press('Shift+Digit1');
  await vp.keyboard.press('Enter');
  await vp.keyboard.type('line 2');
  await waitFor(async () => (await tpage.inputValue('#t')).includes('line 2'), 'typed text', 8000);
  const typed = await tpage.inputValue('#t');
  ok(typed === 'Hello from remora!\nline 2', `text arrived on the client exactly: ${JSON.stringify(typed)}`);
  ok(Number(await tpage.textContent('#c')) >= 1, 'mouse click arrived on the client');
  await sleep(500);
  const typingKB = net.bytes / 1024, wholeKB = (net.frames * keyframe) / 1024;
  console.log(`    typing ${typed.length} characters: ${net.frames} updates, ${typingKB.toFixed(1)} KB sent ` +
    `(whole-screen frames would have been about ${wholeKB.toFixed(0)} KB)`);
  // How many updates the typing lands in depends on timing (1 or 2 here), so compare per update.
  ok(typingKB < wholeKB / 2, 'changed-area updates use far less data than whole frames');

  step('Quality presets');
  for (const preset of ['minimal', 'low', 'high']) {
    resetNet();
    await vp.selectOption('#vw-quality', preset);
    await waitFor(() => net.frames > 0 && (vp.textContent('#vw-stats').then((t) => t.includes(preset))), `${preset} applied`, 8000);
    console.log(`    ${preset}: full picture ${(net.sizes[0] / 1024).toFixed(1)} KB`);
  }
  await vp.selectOption('#vw-quality', 'auto');
  ok(true, 'quality presets switch live and show in the viewer');
  await sleep(700);
  await vp.screenshot({ path: `${SHOTS}/06-viewer-control.png` });

  step('File transfer in both directions');
  await vp.click('#vw-files-btn');
  await vp.waitForSelector('#fp-list .fp-row');
  ok((await vp.inputValue('#fp-path')) === agentHome, 'file panel opens in the remote user\'s home folder');
  const upName = 'tool-from-technician.bin', upData = crypto.randomBytes(1024 * 1024 + 77);
  await vp.setInputFiles('#fp-input', { name: upName, mimeType: 'application/octet-stream', buffer: upData });
  await vp.waitForSelector('#fp-transfers .xfer:has-text("Saved to")', { timeout: 30000 });
  const landed = fs.readFileSync(path.join(agentHome, upName));
  ok(Buffer.compare(landed, upData) === 0, `upload arrived intact on the client (${(upData.length / 1048576).toFixed(2)} MB)`);
  await vp.setInputFiles('#fp-input', { name: upName, mimeType: 'application/octet-stream', buffer: Buffer.from('second copy') });
  await vp.waitForSelector(`#fp-transfers .xfer:has-text("${upName.replace('.bin', ' (1).bin')}")`, { timeout: 15000 });
  ok(fs.existsSync(path.join(agentHome, 'tool-from-technician (1).bin')), 'existing files are never overwritten (saved as "name (1)")');
  const row = vp.locator('#fp-list .fp-row', { hasText: 'report-from-client.bin' });
  const [dl] = await Promise.all([vp.waitForEvent('download', { timeout: 30000 }), row.locator('button[data-dl]').click()]);
  const got = fs.readFileSync(await dl.path());
  ok(Buffer.compare(got, fs.readFileSync(path.join(agentHome, 'report-from-client.bin'))) === 0 && dl.suggestedFilename() === 'report-from-client.bin',
    `download arrived intact in the technician's browser (${(got.length / 1024).toFixed(0)} KB)`);
  await vp.locator('#fp-list .fp-row.dir .nm').first().click().catch(() => {});
  await vp.screenshot({ path: `${SHOTS}/06b-files.png` });
  await vp.click('#fp-close');

  step('Chat with the person at the computer');
  await vp.click('#vw-chat-btn');
  await vp.fill('#ch-input', 'Hi, I am looking at your printer settings now.');
  await vp.press('#ch-input', 'Enter');
  await vp.waitForSelector('#ch-list .ch-msg.mine:has-text("printer settings")');
  await waitFor(() => fs.existsSync(zenityLog) && fs.readFileSync(zenityLog, 'utf8').includes('printer settings'), 'chat dialog on the computer', 8000);
  ok(fs.readFileSync(zenityLog, 'utf8').includes('--entry'), 'message shows on the computer in a dialog with a reply box');
  await vp.waitForSelector('#ch-list .ch-msg:not(.mine):has-text("printer is in the hallway")', { timeout: 8000 });
  ok(true, 'the user\'s reply appears in the technician\'s chat panel');
  await vp.screenshot({ path: `${SHOTS}/06c-chat.png` });
  await closeViewer(vp);
  ok(true, 'Close ends the session and closes the viewer tab');
  vp = await connect(page, page.locator('#m-rows button[data-act=connect]'));
  await vp.click('#vw-chat-btn');
  await vp.waitForSelector('#ch-list .ch-msg:has-text("printer is in the hallway")');
  ok(true, 'reconnecting shows the earlier conversation');
  await vp.close();

  step('Attended session: client denies, then allows');
  await page.click('[data-tab=support]');
  await page.fill('#f-session [name=label]', 'Jane at Acme, ticket 4411');
  await page.click('#f-session button.primary');
  const code1 = (await page.textContent('.big-code')).trim();
  await page.screenshot({ path: `${SHOTS}/07-support-code.png` });

  const join = await ctx.newPage();
  await join.goto(`${BASE}/join?code=${code1}`);
  await join.waitForSelector('#next:not(.hidden)');
  await join.screenshot({ path: `${SHOTS}/08-client-join.png` });
  await join.close();

  const agentBin = path.join(ROOT, 'agent/dist/remora-agent-linux-amd64');
  // No dialog tool and no terminal: the prompt cannot be answered, so it counts as Deny.
  run(agentBin, ['--server', BASE, '--code', code1, '--demo', '--insecure']);
  await page.click('[data-tab=machines]');
  await page.waitForSelector('#m-rows .pill.amber');
  vp = await connect(page, page.locator('#m-rows tr', { hasText: 'Jane at Acme' }).locator('button[data-act=connect]'));
  await waitFor(async () => (await vp.textContent('#vw-status')) === 'Declined', 'decline');
  ok(true, 'client declined: technician sees nothing');
  await vp.screenshot({ path: `${SHOTS}/09-declined.png` });
  await vp.close();

  await page.click('[data-tab=support]');
  await page.click('#f-session button.primary');
  const code2 = await waitFor(async () => { const c = (await page.textContent('.big-code')).trim(); return c !== code1 && c; }, 'new code');
  run(agentBin, ['--server', BASE, '--code', code2, '--demo', '--insecure', '--yes']);
  await page.click('[data-tab=machines]');
  await page.waitForSelector(`#m-rows .pill.amber:has-text("${code2}")`);
  vp = await connect(page, page.locator('#m-rows tr', { hasText: code2 }).locator('button[data-act=connect]'));
  await waitFor(async () => (await vp.textContent('#vw-status')) === 'Viewing', 'live after consent');
  await waitFor(() => vp.evaluate(() => document.querySelector('#vw-canvas').width > 100), 'attended frame');
  ok(true, 'client allowed: live view');

  step('Multiple monitors (demo agent has two 1280x720 monitors side by side)');
  await vp.waitForSelector('#vw-display:not(.hidden)');
  const opts = await vp.$$eval('#vw-display option', (os) => os.map((o) => o.textContent));
  ok(opts.length === 3 && opts[2] === 'All screens', `monitor picker offers: ${opts.join(', ')}`);
  const ratio = () => vp.evaluate(() => { const c = document.querySelector('#vw-canvas'); return c.width / c.height; });
  // Pixel brightness at a fraction of the picture, to find the agent's pointer marker.
  const bright = (fx, fy) => vp.evaluate(([fx, fy]) => {
    const c = document.querySelector('#vw-canvas');
    const d = c.getContext('2d').getImageData(Math.round(fx * c.width), Math.round(fy * c.height), 1, 1).data;
    return d[0] > 235 && d[1] > 235 && d[2] > 235;
  }, [fx, fy]);
  await vp.selectOption('#vw-display', '-1');
  await waitFor(async () => Math.abs((await ratio()) - 2560 / 720) < 0.05, 'all-screens picture');
  ok(true, '"All screens" shows both monitors side by side');
  await vp.check('#vw-control');
  await waitFor(async () => (await vp.textContent('#vw-status')) === 'Controlling', 'control on');
  const cb3 = await vp.locator('#vw-canvas').boundingBox();
  await vp.mouse.move(cb3.x + 0.75 * cb3.width, cb3.y + 0.5 * cb3.height); // centre of monitor 2
  await waitFor(() => bright(0.75, 0.5), 'pointer on monitor 2 in all-screens view', 8000);
  ok(true, 'mouse position maps correctly across monitors in "All screens"');
  await sleep(300);
  await vp.screenshot({ path: `${SHOTS}/06a-all-screens.png` });
  await vp.selectOption('#vw-display', '1');
  await waitFor(async () => Math.abs((await ratio()) - 1280 / 720) < 0.05 && bright(0.5, 0.5), 'monitor 2 alone, pointer at its centre');
  ok(true, 'switching to monitor 2 shows only that monitor, with the pointer where expected');
  const cb4 = await vp.locator('#vw-canvas').boundingBox();
  await vp.mouse.move(cb4.x + 0.25 * cb4.width, cb4.y + 0.25 * cb4.height);
  await waitFor(() => bright(0.25, 0.25), 'pointer follows on monitor 2', 8000);
  ok(true, 'mouse maps correctly within monitor 2');
  await vp.close();

  const reused = spawn(agentBin, ['--server', BASE, '--code', code2, '--demo', '--insecure', '--yes']);
  const code = await new Promise((r) => reused.on('exit', r));
  ok(code === 0, 'a support code only works once (second agent rejected and exited)');

  step('Computer details: snapshot thumbnail, refresh, and machine info');
  await page.click('[data-tab=machines]');
  await page.waitForSelector('#m-rows img.thumb', { timeout: 20000 });
  await page.screenshot({ path: `${SHOTS}/11-computers-thumbnails.png` });
  ok(true, 'computer list shows a desktop snapshot thumbnail');
  const thumbInfo = await page.$eval('#m-rows img.thumb', async (img) => {
    await img.decode();
    return { w: img.naturalWidth, h: img.naturalHeight, src: img.getAttribute('src') };
  });
  const snapRes = await page.request.get(`${BASE}${thumbInfo.src}`);
  const snapBytes = (await snapRes.body()).length;
  console.log(`    snapshot: ${thumbInfo.w}x${thumbInfo.h}, ${(snapBytes / 1024).toFixed(1)} KB`);
  ok(thumbInfo.w <= 960 && thumbInfo.h <= 540 && thumbInfo.w > 100 && snapBytes < 150 * 1024, 'snapshot is small (fits 960x540, well under 150 KB)');
  const anon = await fetch(`${BASE}${thumbInfo.src}`);
  ok(anon.status === 401, 'snapshot needs a signed-in technician');

  await page.click('#m-rows [data-act=details]');
  await page.waitForSelector('#md-cards dl');
  await waitFor(async () => (await page.textContent('#md-cards')).includes('Private address'), 'machine info on details page');
  const cardsText = await page.textContent('#md-cards');
  for (const label of ['Operating system', 'Processor', 'Memory', 'Private address', 'MAC address', 'Time zone', 'Uptime', 'Agent version'])
    ok(cardsText.includes(label), `details page shows ${label}`);
  ok((await page.textContent('#md-glance')).includes('Idle time'), 'details page shows idle time');
  ok(await page.$eval('#md-snap', (i) => !i.classList.contains('hidden') && i.naturalWidth > 0), 'details page shows the snapshot');

  const firstSnap = await page.getAttribute('#md-snap', 'src');
  await sleep(1100); // snapshot times are in ms; make sure the next one differs
  await page.click('#md-snap-refresh');
  await waitFor(async () => (await page.getAttribute('#md-snap', 'src')) !== firstSnap, 'refreshed snapshot', 20000);
  ok(true, '"Refresh snapshot" brings a new picture');

  await page.click('#md-edit');
  await page.fill('#dlg input[name=site]', 'Main office');
  await page.fill('#dlg input[name=deviceType]', 'Desktop');
  await page.click('#dlg button[value=ok]');
  await waitFor(async () => (await page.textContent('#md-cards')).includes('Main office'), 'site saved');
  ok((await page.textContent('#md-cards')).includes('Desktop'), 'site and device type can be edited');
  await page.screenshot({ path: `${SHOTS}/12-computer-details.png`, fullPage: true });

  step('Per-user access: a technician limited to one group, another to nothing');
  const machineId = JSON.parse(fs.readFileSync('/etc/remora/agent.json', 'utf8')).id;
  await page.click('[data-tab=users]');
  await page.fill('#f-user [name=username]', 'tech-acme');
  await page.fill('#f-user [name=password]', 'acme-password-1');
  await page.selectOption('#f-user [name=accessMode]', 'some');
  await page.click('#f-user button.primary');
  await page.waitForSelector('#dlg[open] .acc-list');
  await page.check('#dlg input[name=group][value="Acme Corp"]');
  await page.screenshot({ path: `${SHOTS}/13-user-access.png` });
  await page.click('#dlg button[value=ok]');
  await page.waitForSelector('#u-rows tr:has-text("tech-acme")');
  ok((await page.textContent('#u-rows tr:has-text("tech-acme")')).includes('Group "Acme Corp"'), 'admin creates a user limited to the Acme Corp group');
  await page.fill('#f-user [name=username]', 'tech-other');
  await page.fill('#f-user [name=password]', 'other-password-1');
  await page.selectOption('#f-user [name=accessMode]', 'some');
  await page.click('#f-user button.primary');
  await page.waitForSelector('#dlg[open] .acc-list');
  await page.click('#dlg button[value=ok]'); // nothing ticked
  await page.waitForSelector('#u-rows tr:has-text("tech-other")');
  ok((await page.textContent('#u-rows tr:has-text("tech-other")')).includes('No computers'), 'a user can be given no computers at all');
  await page.screenshot({ path: `${SHOTS}/14-users.png` });

  async function signInAs(username, password) {
    const c = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const p = await c.newPage();
    p.on('pageerror', (e) => console.log('  page error:', e.message));
    await p.goto(BASE);
    await p.fill('#f-login [name=username]', username);
    await p.fill('#f-login [name=password]', password);
    await p.click('#f-login button.primary');
    await p.waitForSelector('#mfa-secret:not(:empty)');
    const sec = (await p.textContent('#mfa-secret')).replace(/\s/g, '');
    await p.fill('#f-mfa-setup [name=code]', totpAt(sec, Math.floor(Date.now() / 30000)));
    await p.click('#f-mfa-setup button.primary');
    await p.waitForSelector('#v-app:not(.hidden)');
    return p;
  }
  const wsOpens = (p) => p.evaluate((id) => new Promise((resolve) => {
    const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/ws/view?machine=${encodeURIComponent(id)}`);
    ws.onopen = () => { ws.close(); resolve(true); };
    ws.onerror = () => resolve(false);
  }), machineId);

  const acme = await signInAs('tech-acme', 'acme-password-1');
  await acme.waitForSelector('#m-rows tr');
  const acmeRows = await acme.$$eval('#m-rows tr', (rs) => rs.map((r) => r.textContent));
  ok(acmeRows.length === 1 && acmeRows[0].includes('Acme Corp'), 'limited user sees only the computer in their group (not other technicians\' support sessions)');
  ok((await acme.request.get(`${BASE}/api/machines/${machineId}`)).status() === 200 && await wsOpens(acme), 'limited user can open details and connect to it');
  ok(!(await acme.isVisible('[data-tab=users]')), 'limited user has no admin tabs');

  const other = await signInAs('tech-other', 'other-password-1');
  await other.waitForSelector('#m-empty:not(.hidden), #m-rows tr', { timeout: 5000 }).catch(() => {});
  ok((await other.$$('#m-rows tr')).length === 0, 'user with no access sees no computers');
  const blocked = await Promise.all([
    other.request.get(`${BASE}/api/machines/${machineId}`),
    other.request.get(`${BASE}/api/machines/${machineId}/snapshot`),
    other.request.post(`${BASE}/api/machines/${machineId}/refresh`, { data: { what: 'snapshot' } }),
    other.request.patch(`${BASE}/api/machines/${machineId}`, { data: { name: 'hijacked' } }),
  ]);
  ok(blocked.every((r) => r.status() === 404), 'details, snapshot, refresh and edit are refused (404) for a computer outside their access');
  ok(!(await wsOpens(other)), 'live view / control / file transfer connection is refused');
  ok((await other.request.get(`${BASE}/api/sessions`).then((r) => r.json())).length === 0, 'support codes made by others are hidden');
  ok((await other.request.get(`${BASE}/api/audit`)).status() === 403, 'audit log stays admin-only');

  // Taking access away ends a live session right away.
  const acmeView = await connect(acme, acme.locator('#m-rows button[data-act=connect]'));
  await waitFor(() => acmeView.evaluate(() => document.querySelector('#vw-canvas').width > 100), 'limited user live view');
  const acmeUser = (await page.request.get(`${BASE}/api/users`).then((r) => r.json())).find((u) => u.username === 'tech-acme');
  await page.request.patch(`${BASE}/api/users/${acmeUser.id}`, { data: { access: { all: false, groups: [], machines: [] } } });
  await waitFor(async () => (await acmeView.textContent('#vw-status')) === 'Disconnected', 'live view closed after access removed', 8000);
  ok(true, 'removing access closes the technician\'s live session');
  // A single computer can be granted on its own.
  await page.request.patch(`${BASE}/api/users/${acmeUser.id}`, { data: { access: { all: false, groups: [], machines: [machineId] } } });
  ok((await acme.request.get(`${BASE}/api/machines`).then((r) => r.json())).map((m) => m.id).join() === machineId, 'a single computer can be granted on its own');
  await acme.context().close();
  await other.context().close();

  step('Auto-update: server offers its build and serves it only with a machine key');
  const mcfg = JSON.parse(fs.readFileSync('/etc/remora/agent.json', 'utf8'));
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const noKey = await fetch(`${BASE}/api/agent/update/linux-amd64`, { headers: { 'X-Remora-Machine': mcfg.id, 'X-Remora-Key': 'wrong' } });
  ok(noKey.status === 403, 'update download refused without the machine key');
  const upd = await fetch(`${BASE}/api/agent/update/linux-amd64`, { headers: { 'X-Remora-Machine': mcfg.id, 'X-Remora-Key': mcfg.key } });
  const dlBody = Buffer.from(await upd.arrayBuffer());
  ok(upd.status === 200 && sha(dlBody) === upd.headers.get('x-remora-sha256') && sha(dlBody) === sha(fs.readFileSync(agentBin)),
    'update download with the machine key matches the build and its SHA-256');
  const { WebSocket } = createRequire(path.join(ROOT, 'server/package.json'))('ws');
  const winBuild = sha(fs.readFileSync(path.join(ROOT, 'agent/dist/remora-agent-windows-amd64.exe')));
  const offer = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws/agent`);
    const timer = setTimeout(() => { ws.close(); reject(new Error('no update offer')); }, 8000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', mode: 'unattended', id: mcfg.id, key: mcfg.key,
      hostname: 'old-build', os: 'Windows', user: 'test', version: '0.1.0', platform: 'windows-amd64', build: '0'.repeat(64), autoUpdate: true })));
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type !== 'update') return;
      ws.send(JSON.stringify({ type: 'update-result', ok: false, error: 'test: not installing' }));
      setTimeout(() => { clearTimeout(timer); ws.close(); resolve(m); }, 300);
    });
  });
  ok(offer.sha256 === winBuild && offer.path === '/api/agent/update/windows-amd64', 'an older agent is offered the current build with its SHA-256');
  const current = await new Promise((resolve) => {
    const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws/agent`);
    let offered = false;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', mode: 'unattended', id: mcfg.id, key: mcfg.key,
      hostname: 'new-build', os: 'Windows', user: 'test', platform: 'windows-amd64', build: winBuild, autoUpdate: true })));
    ws.on('message', (d) => { if (JSON.parse(d).type === 'update') offered = true; });
    setTimeout(() => { ws.close(); resolve(!offered); }, 1500);
  });
  ok(current, 'an agent already on the current build is not offered an update');
  // An agent from before snapshots (0.1.x): the dashboard says to reinstall instead of waiting forever.
  const oldWs = new WebSocket(`${BASE.replace('http', 'ws')}/ws/agent`);
  await new Promise((r) => { oldWs.on('open', () => oldWs.send(JSON.stringify({ type: 'hello', mode: 'unattended', id: mcfg.id, key: mcfg.key,
    hostname: 'old-agent', os: 'Windows', user: 'test', version: '0.1.0' }))); oldWs.on('message', r); });
  const oldDetails = await (await page.request.get(`${BASE}/api/machines/${mcfg.id}`)).json();
  const oldRefresh = await page.request.post(`${BASE}/api/machines/${mcfg.id}/refresh`, { data: { what: 'snapshot' } });
  ok(oldDetails.agentOutdated === true && oldRefresh.status() === 409 && (await oldRefresh.json()).error.includes('older agent'),
    'an old agent is flagged and "Refresh snapshot" explains it needs a reinstall');
  oldWs.close();

  step('Audit log');
  await page.click('[data-tab=audit]');
  await page.waitForSelector('#a-rows tr');
  await page.screenshot({ path: `${SHOTS}/10-audit.png` });
  const actions = await page.$$eval('#a-rows code', (els) => els.map((e) => e.textContent));
  for (const a of ['file.uploaded', 'file.downloaded', 'mfa.enrolled', 'installer.created', 'agent.enrolled', 'session.view_start', 'session.control_on', 'session.consent_denied', 'session.consent_granted', 'join.rejected', 'agent.update_offered', 'agent.update_failed', 'machine.snapshot_requested', 'user.access_changed', 'session.access_denied', 'session.chat'])
    ok(actions.includes(a), `audit has ${a}`);

  console.log(`\nALL PASSED. Screenshots in ${SHOTS}`);
} catch (e) {
  console.error('\n' + e.stack);
  try { const p = browser.contexts()[0].pages()[0]; await p.screenshot({ path: `${SHOTS}/FAILED.png` }); console.error('status:', await p.textContent('#vw-status'), '| msg:', await p.textContent('#vw-msg')); } catch {}
  process.exitCode = 1;
} finally {
  await browser?.close(); await target?.close();
  for (const p of procs) p.kill();
  try { execFileSync('/opt/remora/remora-agent', ['uninstall']); } catch {}
  setTimeout(() => process.exit(), 300);
}
