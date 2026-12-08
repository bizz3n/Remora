// Remora technician dashboard
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (t) => (t ? new Date(t).toLocaleString() : '—');
function ago(t) {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
const osIcon = (os = '') => (/win/i.test(os) ? 'Windows' : /mac|darwin/i.test(os) ? 'macOS' : /linux/i.test(os) ? 'Linux' : os || '—');

async function api(method, url, body) {
  const res = await fetch(url, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.startsWith('/api/login') && !url.startsWith('/api/mfa')) { boot(); }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- tiny dialog helper ----------
function dialog({ title, html = '', fields = [], ok = 'OK', danger = false, raw = false, wide = false, onOpen }) {
  const dlg = $('#dlg'), form = $('#dlg-form');
  form.innerHTML = `<h2>${esc(title)}</h2>${html}${fields.map((f) =>
    `<label>${esc(f.label)}<input name="${f.name}" type="${f.type || 'text'}" value="${esc(f.value || '')}" ${f.required ? 'required' : ''} ${f.minlength ? `minlength="${f.minlength}"` : ''}></label>`).join('')}
    <div class="row end"><button value="cancel" formnovalidate class="ghost">Cancel</button><button value="ok" class="${danger ? 'danger' : 'primary'}">${esc(ok)}</button></div>`;
  dlg.classList.toggle('wide', wide);
  dlg.showModal();
  onOpen?.(form);
  return new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue === 'ok' ? (raw ? new FormData(form) : Object.fromEntries(new FormData(form))) : null);
  });
}
function toast(msg, isErr = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (isErr ? ' err' : ''); t.textContent = msg;
  document.body.append(t); setTimeout(() => t.remove(), 3500);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

// ---------- views ----------
let me = null;
let brand = 'Remora';
function show(view) {
  $$('body > section').forEach((s) => s.classList.toggle('hidden', s.id !== view));
}
async function boot() {
  const r = await api('GET', '/api/me');
  brand = r.brand; document.title = r.brand; $$('.brand-name').forEach((e) => (e.textContent = r.brand));
  me = r.user;
  if (!me) return show('v-login');
  if (r.mfa === 'setup') return startMfaSetup();
  if (r.mfa === 'verify') { show('v-mfa-verify'); return $('#f-mfa-verify input').focus(); }
  $('#me-name').textContent = `${me.username} (${me.role})`;
  $$('[data-admin]').forEach((e) => e.classList.toggle('hidden', me.role !== 'admin'));
  show('v-app');
  const h = location.hash.slice(1);
  if (h.startsWith('view/')) return openViewerHere(decodeURIComponent(h.slice(5)));
  if (h.startsWith('machine/')) openMachine(decodeURIComponent(h.slice(8)));
  else openTab(h || 'machines');
}

function formHandler(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('[data-err]', form); if (err) err.textContent = '';
    const btn = $('button.primary', form); if (btn) btn.disabled = true;
    try { await fn(Object.fromEntries(new FormData(form)), form); }
    catch (ex) { if (err) err.textContent = ex.message; else toast(ex.message, true); }
    finally { if (btn) btn.disabled = false; }
  });
}

formHandler($('#f-login'), async (d) => {
  const r = await api('POST', '/api/login', d);
  $('#f-login').reset();
  if (r.next === 'mfa-setup') startMfaSetup(); else { show('v-mfa-verify'); $('#f-mfa-verify input').focus(); }
});
async function startMfaSetup() {
  show('v-mfa-setup');
  const r = await api('POST', '/api/mfa/setup');
  $('#mfa-qr').src = r.qr; $('#mfa-secret').textContent = r.secret.match(/.{1,4}/g).join(' ');
}
formHandler($('#f-mfa-setup'), async (d, f) => { await api('POST', '/api/mfa/verify', d); f.reset(); boot(); });
formHandler($('#f-mfa-verify'), async (d, f) => { await api('POST', '/api/mfa/verify', d); f.reset(); boot(); });
$$('[data-logout]').forEach((b) => b.addEventListener('click', async () => { await api('POST', '/api/logout'); boot(); }));
$('#btn-password').addEventListener('click', guard(async () => {
  const d = await dialog({ title: 'Change password', ok: 'Change', fields: [
    { name: 'current', label: 'Current password', type: 'password', required: true },
    { name: 'next', label: 'New password (10+ characters)', type: 'password', required: true, minlength: 10 }] });
  if (d) { await api('POST', '/api/me/password', d); toast('Password changed'); }
}));

// ---------- tabs ----------
let refreshTimer = null;
const loaders = { machines: loadMachines, support: loadSessions, installers: loadInstallers, users: loadUsers, audit: () => loadAudit(true) };
function openTab(name) {
  if (!loaders[name]) name = 'machines';
  current = null;
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== `t-${name}`));
  history.replaceState(null, '', `#${name}`);
  clearInterval(refreshTimer);
  guard(loaders[name])();
  if (name === 'machines' || name === 'support') refreshTimer = setInterval(guard(loaders[name]), 4000);
}
$('#tabs').addEventListener('click', (e) => { if (e.target.dataset.tab) openTab(e.target.dataset.tab); });

// ---------- machines ----------
let machines = [];
async function loadMachines() {
  machines = await api('GET', '/api/machines');
  renderMachines();
}
function renderMachines() {
  const q = $('#m-filter').value.toLowerCase(), onlineOnly = $('#m-online').checked;
  const list = machines.filter((m) => (!onlineOnly || m.online) &&
    [m.name, m.group, m.user, m.os, m.hostname].join(' ').toLowerCase().includes(q));
  $('#m-empty').classList.toggle('hidden', machines.length > 0);
  $('#m-rows').innerHTML = list.map((m) => `
    <tr data-id="${esc(m.id)}">
      <td><span class="dot ${m.online ? 'on' : ''}" title="${m.online ? 'Online' : 'Offline'}"></span></td>
      <td class="shot">${m.kind === 'unattended' ? `${m.snapAt
        ? `<img class="thumb" data-act="details" src="/api/machines/${esc(m.id)}/snapshot?t=${m.snapAt}" alt="" loading="lazy" title="Snapshot ${esc(ago(m.snapAt))}">`
        : '<div class="thumb none" data-act="details">No snapshot</div>'}
        ${m.online ? '<button class="link" data-act="snap">Refresh snapshot</button>' : ''}` : ''}</td>
      <td class="${m.kind === 'unattended' ? 'mname' : ''}" ${m.kind === 'unattended' ? 'data-act="details"' : ''}><b ${m.kind === 'unattended' ? 'data-act="details"' : ''}>${esc(m.name)}</b>${m.kind === 'attended' ? ` <span class="pill amber">Support code ${esc(m.code || '')}</span>` : ''}<div class="small muted">${esc(m.hostname || '')}</div></td>
      <td>${esc(m.group || '')}</td>
      <td title="${esc(m.os)}">${esc(osIcon(m.os))}</td>
      <td>${esc(m.user || '')}</td>
      <td>${m.online ? 'Online now' : esc(ago(m.lastSeen))}</td>
      <td class="actions">
        <button class="primary" data-act="connect" ${m.online ? '' : 'disabled'}>Connect</button>
        ${m.kind === 'unattended' ? '<button class="ghost" data-act="edit">Edit</button>' : ''}
        ${me.role === 'admin' && m.kind === 'unattended' ? '<button class="ghost danger-text" data-act="delete">Remove</button>' : ''}
      </td>
    </tr>`).join('');
}
$('#m-filter').addEventListener('input', renderMachines);
$('#m-online').addEventListener('change', renderMachines);
$('#m-rows').addEventListener('click', guard(async (e) => {
  const act = e.target.dataset.act; if (!act) return;
  const m = machines.find((x) => x.id === e.target.closest('tr').dataset.id);
  if (act === 'connect') openViewerTab(m.id);
  if (act === 'details') openMachine(m.id);
  if (act === 'snap') await requestSnapshot(m.id, e.target);
  if (act === 'edit') {
    const d = await dialog({ title: 'Edit computer', ok: 'Save', fields: [{ name: 'name', label: 'Name', value: m.name, required: true }, { name: 'group', label: 'Group', value: m.group }] });
    if (d) { await api('PATCH', `/api/machines/${m.id}`, d); loadMachines(); }
  }
  if (act === 'delete') {
    const d = await dialog({ title: `Remove ${m.name}?`, danger: true, ok: 'Remove',
      html: `<p>The computer will disappear from the list and its key stops working.</p><label class="chk"><input type="checkbox" name="uninstall" value="1" checked> Also uninstall the agent if it's online</label>` });
    if (d) { await api('DELETE', `/api/machines/${m.id}${d.uninstall ? '?uninstall=1' : ''}`); loadMachines(); }
  }
}));

// ---------- computer details ----------
let current = null; // details page shown: { id, data }
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function requestSnapshot(id, btn) {
  if (btn) btn.disabled = true;
  try {
    await api('POST', `/api/machines/${encodeURIComponent(id)}/refresh`, { what: 'snapshot' });
    toast('Snapshot requested');
    const snapOf = () => (current?.id === id ? current.data?.snapAt : machines.find((x) => x.id === id)?.snapAt);
    const before = snapOf();
    for (let i = 0; i < 10 && snapOf() === before; i++) { // usually arrives within a few seconds
      await sleepMs(1500);
      if (current?.id === id) await loadMachine(); else await loadMachines();
    }
  } finally { if (btn) btn.disabled = false; }
}
function openMachine(id) {
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'machines'));
  $$('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== 't-machine'));
  history.replaceState(null, '', `#machine/${encodeURIComponent(id)}`);
  clearInterval(refreshTimer);
  current = { id, data: null };
  $('#md-name').textContent = ''; $('#md-sub').textContent = ''; $('#md-glance').innerHTML = ''; $('#md-cards').innerHTML = '';
  guard(loadMachine)();
  refreshTimer = setInterval(guard(loadMachine), 10000);
}
async function loadMachine() {
  if (!current) return;
  const id = current.id;
  const d = await api('GET', `/api/machines/${encodeURIComponent(id)}`);
  if (current?.id !== id) return;
  current.data = d;
  renderMachine(d);
}
const dur = (sec) => {
  if (sec == null || sec < 0) return '';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
// rows: [label, value, valueIsHtml]; empty values are left out
const kv = (rows) => `<dl class="kv">${rows.filter(([, v]) => v !== '' && v != null)
  .map(([k, v, html]) => `<dt>${esc(k)}</dt><dd>${html ? v : esc(v)}</dd>`).join('')}</dl>`;
function renderMachine(d) {
  const i = d.info || {};
  $('#md-name').innerHTML = `<span class="dot ${d.online ? 'on' : ''}"></span>${esc(d.name)}`;
  $('#md-sub').textContent = [d.group, d.online ? 'Online now' : `Last seen ${ago(d.lastSeen)}`].filter(Boolean).join(' · ');
  $('#md-connect').disabled = !d.online;
  const installed = d.kind === 'unattended';
  $('#md-snap-refresh').disabled = !d.online || !installed;
  $('#md-info-refresh').disabled = !d.online || !installed;
  $('#md-edit').classList.toggle('hidden', !installed);

  const img = $('#md-snap'), src = d.snapAt ? `/api/machines/${encodeURIComponent(d.id)}/snapshot?t=${d.snapAt}` : '';
  img.classList.toggle('hidden', !src); $('#md-nosnap').classList.toggle('hidden', !!src);
  if (src && img.getAttribute('src') !== src) img.src = src;
  $('#md-outdated').classList.toggle('hidden', !d.agentOutdated);
  $('#md-outdated-v').textContent = d.agentVersion || 'unknown';
  $('#md-snap-age').textContent = d.agentOutdated && !d.snapAt ? 'This agent is too old to send snapshots' : d.snapAt
    ? `Taken ${ago(d.snapAt)}${d.snapCheckedAt && d.snapCheckedAt - d.snapAt > 60000 ? `, still the same ${ago(d.snapCheckedAt)}` : ''}`
    : (d.online ? 'Waiting for the first snapshot' : 'Snapshots arrive while the computer is online');
  $('#md-info-age').textContent = d.infoAt ? `Details updated ${ago(d.infoAt)} (${fmtTime(d.infoAt)})` : 'No details reported yet.';

  const idle = d.online && d.presenceAt && d.idleSec != null && d.idleSec >= 0 ? (d.idleSec < 60 ? 'Active now' : dur(d.idleSec)) : '';
  $('#md-glance').innerHTML = `<h3>Session</h3>${kv([
    ['Status', d.online ? 'Online' : `Offline, last seen ${ago(d.lastSeen)}`],
    ['Signed-in user', d.user || (d.online ? 'Nobody (sign-in screen)' : '')],
    ['Idle time', idle],
    ['Technicians connected', d.connected.join(', ') || 'None'],
    ['Last technician', d.lastConnected ? `${d.lastConnected.by}, ${ago(d.lastConnected.at)} (${fmtTime(d.lastConnected.at)})` : 'Never'],
    ['Local admin', i.localAdmin == null ? '' : i.localAdmin ? 'Yes' : 'No'],
  ])}`;

  const memUsed = i.memTotalMB && i.memAvailMB != null ? i.memTotalMB - i.memAvailMB : null;
  const pct = memUsed != null ? Math.round((memUsed / i.memTotalMB) * 100) : null;
  const mem = i.memTotalMB ? `${memUsed != null ? `${memUsed.toLocaleString()} MB used of ` : ''}${i.memTotalMB.toLocaleString()} MB${
    pct != null ? `<div class="meter ${pct > 85 ? 'hot' : ''}"><i data-pct="${pct}"></i></div>` : ''}` : '';
  const cards = [
    ['Organization', [['Company / group', d.group], ['Site', d.site], ['Department', d.department], ['Device type', d.deviceType],
      ['Description', i.description]]],
    ['Device', [['Machine', i.machine || d.hostname],
      ['Operating system', [i.os || d.os, i.locale && `(${i.locale})`].filter(Boolean).join(' ')],
      ['OS installed', i.osInstalled ? fmtTime(i.osInstalled) : ''],
      ['Processor', i.cpu ? `${i.cpu} (${i.cpuThreads} threads, ${i.arch})` : i.cpuThreads ? `${i.cpuThreads} threads, ${i.arch}` : ''],
      ['Memory', mem, true],
      ['Manufacturer & model', [i.manufacturer, i.model].filter(Boolean).join(' ')],
      ['Product / serial', [i.product, i.serial].filter(Boolean).join(' / ')]]],
    ['Network', [['Public address', d.publicIP], ['Private address', i.privateIP], ['MAC address', i.mac]]],
    ['Other', [['Agent version', i.agentVersion || d.agentVersion], ['Time zone', i.timeZone], ['Uptime', dur(i.uptimeSec)],
      ['Added', d.created ? fmtTime(d.created) : ''], ['Computer ID', d.id]]],
  ];
  $('#md-cards').innerHTML = cards.map(([t, rows]) => `<section class="card"><h3>${esc(t)}</h3>${kv(rows)}</section>`).join('');
  $$('#md-cards [data-pct]').forEach((el) => { el.style.width = `${el.dataset.pct}%`; });
}
$('#md-back').addEventListener('click', () => openTab('machines'));
$('#md-snap-refresh').addEventListener('click', guard((e) => requestSnapshot(current.id, e.target)));
$('#md-info-refresh').addEventListener('click', guard(async (e) => {
  e.target.disabled = true;
  try {
    const before = current.data?.infoAt;
    await api('POST', `/api/machines/${encodeURIComponent(current.id)}/refresh`, { what: 'info' });
    for (let n = 0; n < 8 && current?.data?.infoAt === before; n++) { await sleepMs(1500); await loadMachine(); }
  } finally { e.target.disabled = false; }
}));
$('#md-connect').addEventListener('click', () => current?.data && openViewerTab(current.id));
$('#md-edit').addEventListener('click', guard(async () => {
  const d = current.data;
  const r = await dialog({ title: 'Edit computer', ok: 'Save', fields: [
    { name: 'name', label: 'Name', value: d.name, required: true }, { name: 'group', label: 'Company / group', value: d.group },
    { name: 'site', label: 'Site', value: d.site }, { name: 'department', label: 'Department', value: d.department },
    { name: 'deviceType', label: 'Device type (e.g. Laptop, Desktop, Server)', value: d.deviceType }] });
  if (r) { await api('PATCH', `/api/machines/${encodeURIComponent(d.id)}`, r); loadMachine(); }
}));

// ---------- support sessions ----------
async function loadSessions() {
  const rows = await api('GET', '/api/sessions');
  $('#s-rows').innerHTML = rows.map((s) => `<tr><td class="code">${esc(s.code)}</td><td>${esc(s.label)}</td><td>${esc(s.createdBy)}</td>
    <td>${fmtTime(s.expiresAt)}</td><td class="actions"><button class="ghost" data-copy="${esc(location.origin)}/join?code=${esc(s.code)}">Copy link</button><button class="ghost danger-text" data-cancel="${esc(s.code)}">Cancel</button></td></tr>`).join('')
    || '<tr><td colspan="5" class="muted">No codes waiting.</td></tr>';
}
formHandler($('#f-session'), async (d, f) => {
  const r = await api('POST', '/api/sessions', { ...d, hours: Number(d.hours) }); f.reset();
  const box = $('#new-code');
  box.classList.remove('hidden');
  box.innerHTML = `<div class="big-code">${esc(r.code)}</div>
    <p>Give the client this code, or send them the link. It works once and expires in ${r.hours} hour${r.hours === 1 ? '' : 's'} (${esc(fmtTime(r.expiresAt))}).</p>
    <div class="row"><input readonly value="${esc(r.joinUrl)}"><button class="ghost" data-copy="${esc(r.joinUrl)}">Copy link</button></div>`;
  loadSessions();
});
document.addEventListener('click', async (e) => {
  const c = e.target.dataset?.copy;
  if (c) { await navigator.clipboard.writeText(c).catch(() => {}); toast('Copied'); }
});
$('#s-rows').addEventListener('click', guard(async (e) => {
  if (e.target.dataset.cancel) { await api('DELETE', `/api/sessions/${e.target.dataset.cancel}`); loadSessions(); }
}));

// ---------- installers ----------
const TARGET_NAMES = {
  'windows-amd64': 'Windows (64-bit)', 'windows-arm64': 'Windows on ARM', 'darwin-arm64': 'macOS (Apple silicon)',
  'darwin-amd64': 'macOS (Intel)', 'linux-amd64': 'Linux (x86-64)', 'linux-arm64': 'Linux (ARM64)',
};
async function loadInstallers() {
  const rows = await api('GET', '/api/installers');
  $('#i-rows').innerHTML = rows.map((t) => `<tr><td>${esc(t.group) || '<span class="muted">none</span>'}</td><td>${t.usesLeft}</td><td>${fmtTime(t.expiresAt)}</td><td>${esc(t.createdBy)}</td>
    <td class="actions"><button class="ghost danger-text" data-revoke="${t.id}">Revoke</button></td></tr>`).join('')
    || '<tr><td colspan="5" class="muted">No active installer links.</td></tr>';
}
formHandler($('#f-installer'), async (d) => {
  const r = await api('POST', '/api/installers', { group: d.group, uses: Number(d.uses), days: Number(d.days) });
  const box = $('#new-installer');
  box.classList.remove('hidden');
  const items = Object.entries(r.links).map(([t, url]) => {
    const win = t.startsWith('windows');
    const cmd = `curl -fsSLo remora-agent "${url}" && chmod +x remora-agent && sudo ./remora-agent install --server "${r.server}" --token "${r.token}" && rm remora-agent`;
    return `<div class="dl"><b>${esc(TARGET_NAMES[t] || t)}</b>
      ${win ? `<p class="small">Download and run on the computer (it asks for admin rights once):</p><a class="button primary" href="${esc(url)}">Download installer</a>`
            : `<p class="small">Run in a terminal on the computer:</p><div class="row"><input readonly value="${esc(cmd)}"><button class="ghost" data-copy="${esc(cmd)}">Copy</button></div>`}</div>`;
  }).join('') || '<p class="err">No agent builds found on the server. See README: build the agents into agent/dist.</p>';
  box.innerHTML = `<p>This installer link works for <b>${r.uses}</b> computer(s) until <b>${fmtTime(r.expiresAt)}</b>. Treat it like a password: anyone with it can add a computer to your dashboard.</p>${items}`;
  loadInstallers();
});
$('#i-rows').addEventListener('click', guard(async (e) => {
  if (e.target.dataset.revoke) { await api('DELETE', `/api/installers/${e.target.dataset.revoke}`); loadInstallers(); }
}));

// ---------- users ----------
let users = [];
async function loadUsers() {
  users = await api('GET', '/api/users');
  $('#u-rows').innerHTML = users.map((u) => `<tr data-id="${u.id}"><td><b>${esc(u.username)}</b></td>
    <td><select data-act="role" ${u.id === me.id ? 'disabled' : ''}><option value="technician" ${u.role === 'technician' ? 'selected' : ''}>Technician</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option></select></td>
    <td>${u.totpEnabled ? '<span class="pill green">On</span>' : '<span class="pill amber">Not set up</span>'}</td>
    <td>${u.disabled ? '<span class="pill red">Disabled</span>' : 'Active'}</td>
    <td>${u.role === 'admin' ? '<span class="muted">All (admin)</span>' : `${esc(accessSummary(u.access))} <button class="link" data-act="access">Change</button>`}</td>
    <td class="actions">${u.id === me.id ? '<span class="muted small">you</span>' : `
      <button class="ghost" data-act="pw">Reset password</button>
      <button class="ghost" data-act="mfa">Reset 2FA</button>
      <button class="ghost" data-act="toggle">${u.disabled ? 'Enable' : 'Disable'}</button>
      <button class="ghost danger-text" data-act="del">Delete</button>`}</td></tr>`).join('');
}
formHandler($('#f-user'), async (d, f) => {
  const limited = d.role !== 'admin' && d.accessMode === 'some';
  let access;
  if (limited) { access = await chooseAccess(d.username, { all: false, groups: [], machines: [] }); if (!access) return; }
  await api('POST', '/api/users', { username: d.username, password: d.password, role: d.role, access });
  f.reset(); toast('User added. They set up 2FA at first sign in.'); loadUsers();
});
function accessSummary(a) {
  if (!a || a.all) return 'All computers';
  const parts = [];
  if (a.groups.length) parts.push(a.groups.length === 1 ? `Group "${a.groups[0]}"` : `${a.groups.length} groups`);
  if (a.machines.length) parts.push(`${a.machines.length} computer${a.machines.length > 1 ? 's' : ''}`);
  return parts.join(' + ') || 'No computers';
}
// Pick "all computers" or any mix of groups and single computers. Resolves to an access object or null.
async function chooseAccess(username, cur) {
  const list = (await api('GET', '/api/machines')).filter((m) => m.kind === 'unattended');
  const groups = [...new Set([...list.map((m) => m.group).filter(Boolean), ...cur.groups])].sort((a, b) => a.localeCompare(b));
  const known = new Set(list.map((m) => m.id));
  const gone = cur.machines.filter((id) => !known.has(id)); // removed computers stay listed until unticked
  const chk = (name, value, label, on, extra = '') =>
    `<label class="chk"><input type="checkbox" name="${name}" value="${esc(value)}" ${on ? 'checked' : ''}> ${label}${extra}</label>`;
  const html = `
    <p class="muted small">Admins always see every computer. Changes apply right away, and any live session ${esc(username)} loses access to is closed.</p>
    <div class="acc-mode">
      <label class="chk"><input type="radio" name="mode" value="all" ${cur.all ? 'checked' : ''}> All computers</label>
      <label class="chk"><input type="radio" name="mode" value="some" ${cur.all ? '' : 'checked'}> Only the groups and computers ticked below</label>
    </div>
    <fieldset class="acc-pick"><legend>Groups <span class="muted small">(includes computers added to the group later)</span></legend>
      <div class="acc-list">${groups.map((g) => chk('group', g, esc(g), cur.groups.includes(g), ` <span class="muted small">${list.filter((m) => m.group === g).length}</span>`)).join('')
        || '<p class="muted small">No groups yet.</p>'}</div>
    </fieldset>
    <fieldset class="acc-pick"><legend>Single computers</legend>
      <input type="search" class="acc-filter" placeholder="Filter computers">
      <div class="acc-list" data-machines>${list.map((m) => chk('machine', m.id, `${esc(m.name)} <span class="muted small">${esc(m.group || 'no group')}</span>`, cur.machines.includes(m.id))).join('')}
        ${gone.map((id) => chk('machine', id, `<span class="muted">${esc(id)} (removed)</span>`, true)).join('')}
        ${list.length || gone.length ? '' : '<p class="muted small">No computers yet.</p>'}</div>
    </fieldset>`;
  const fd = await dialog({ title: `Computers ${username} can reach`, html, ok: 'Save', raw: true, wide: true, onOpen: (form) => {
    const sync = () => { const all = form.querySelector('input[name=mode]:checked')?.value === 'all';
      form.querySelectorAll('.acc-pick').forEach((f) => { f.disabled = all; }); };
    form.querySelectorAll('input[name=mode]').forEach((r) => r.addEventListener('change', sync));
    form.querySelector('.acc-filter').addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase();
      form.querySelectorAll('[data-machines] label').forEach((l) => l.classList.toggle('hidden', !l.textContent.toLowerCase().includes(q)));
    });
    sync();
  } });
  if (!fd) return null;
  return { all: fd.get('mode') === 'all', groups: fd.getAll('group'), machines: fd.getAll('machine') };
}
$('#u-rows').addEventListener('change', guard(async (e) => {
  if (e.target.dataset.act === 'role') { await api('PATCH', `/api/users/${e.target.closest('tr').dataset.id}`, { role: e.target.value }); loadUsers(); }
}));
$('#u-rows').addEventListener('click', guard(async (e) => {
  const act = e.target.dataset.act; if (!act || act === 'role') return;
  const u = users.find((x) => x.id === Number(e.target.closest('tr').dataset.id));
  if (act === 'pw') {
    const d = await dialog({ title: `Reset password for ${u.username}`, ok: 'Reset', fields: [{ name: 'password', label: 'New password (10+ characters)', type: 'password', required: true, minlength: 10 }] });
    if (d) await api('PATCH', `/api/users/${u.id}`, d);
  }
  if (act === 'mfa' && await dialog({ title: `Reset 2FA for ${u.username}?`, html: '<p>They will be signed out and must set up 2FA again at next sign in.</p>', ok: 'Reset 2FA', danger: true }))
    await api('PATCH', `/api/users/${u.id}`, { resetMfa: true });
  if (act === 'toggle') await api('PATCH', `/api/users/${u.id}`, { disabled: !u.disabled });
  if (act === 'access') {
    const access = await chooseAccess(u.username, u.access);
    if (access) { await api('PATCH', `/api/users/${u.id}`, { access }); toast(`Access updated for ${u.username}`); }
  }
  if (act === 'del' && await dialog({ title: `Delete ${u.username}?`, ok: 'Delete', danger: true })) await api('DELETE', `/api/users/${u.id}`);
  loadUsers();
}));

// ---------- audit ----------
let auditRows = [];
async function loadAudit(reset) {
  const before = !reset && auditRows.length ? auditRows.at(-1).id : '';
  const rows = await api('GET', `/api/audit?q=${encodeURIComponent($('#a-filter').value)}&before=${before}`);
  auditRows = reset ? rows : auditRows.concat(rows);
  $('#a-rows').innerHTML = auditRows.map((a) => `<tr class="${/fail|denied|rate|reject/.test(a.action) ? 'warn' : ''}"><td>${fmtTime(a.ts)}</td><td>${esc(a.username || '')}</td><td><code>${esc(a.action)}</code></td>
    <td>${esc(a.target || '')}</td><td>${esc(a.ip || '')}</td><td class="small">${esc(a.detail || '')}</td></tr>`).join('');
  $('#a-more').classList.toggle('hidden', rows.length < 200);
}
let auditDebounce;
$('#a-filter').addEventListener('input', () => { clearTimeout(auditDebounce); auditDebounce = setTimeout(guard(() => loadAudit(true)), 300); });
$('#a-more').addEventListener('click', guard(() => loadAudit(false)));

// ---------- remote viewer ----------
// Each connection opens in its own browser tab (#view/<id>), so the dashboard stays put.
let vw = null;
function openViewerTab(id) {
  const tab = window.open(`${location.pathname}#view/${encodeURIComponent(id)}`, '_blank');
  if (!tab) toast('Your browser blocked the new tab. Allow pop-ups for this site and try again.', true);
}
async function openViewerHere(id) {
  clearInterval(refreshTimer);
  show('v-viewer');
  $('#vw-title').textContent = '';
  try {
    const m = await api('GET', `/api/machines/${encodeURIComponent(id)}`);
    openViewer(m);
  } catch (e) {
    setStatus('Not available', 'red');
    $('#vw-msg').textContent = e.message;
  }
}
function openViewer(m) {
  show('v-viewer');
  document.title = `${m.name} · ${brand}`;
  clearInterval(refreshTimer);
  $('#vw-title').textContent = m.name;
  $('#vw-control').checked = false;
  const canvas = $('#vw-canvas'), ctx = canvas.getContext('2d');
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws/view?machine=${encodeURIComponent(m.id)}`);
  ws.binaryType = 'arraybuffer';
  vw = { ws, m, control: false, fit: true, bytes: 0, frames: 0, quality: null };
  setStatus('Connecting…');
  $('#vw-quality').value = 'auto';
  $('#vw-display').classList.add('hidden');
  fp = { path: '', parent: '', entries: [] }; transfers.clear(); renderTransfers();
  resetChat();
  $('#vw-files').classList.add('hidden');
  $('#vw-stats').textContent = '';
  const statsTimer = setInterval(() => {
    if (vw?.ws !== ws) return clearInterval(statsTimer);
    const kbps = Math.round((vw.bytes * 8) / 1000);
    const q = vw.quality ? ` · ${vw.quality.level}${vw.quality.auto ? ' (auto)' : ''}` : '';
    $('#vw-stats').textContent = `${kbps >= 1000 ? (kbps / 1000).toFixed(1) + ' Mbps' : kbps + ' kbps'} · ${vw.frames} fps${q}`;
    vw.bytes = 0; vw.frames = 0;
  }, 1000);

  // Frames: 'R' v1 | w u16 | h u16 | flags u8 | count u16 | count x (x,y,w,h u16, len u32, JPEG)
  let queue = Promise.resolve();
  function onFrame(buf) {
    vw.bytes += buf.byteLength; vw.frames++;
    const dv = new DataView(buf);
    if (dv.getUint8(0) !== 0x52) return;
    const fw = dv.getUint16(2, true), fh = dv.getUint16(4, true), count = dv.getUint16(7, true);
    const tiles = [];
    let o = 9;
    for (let i = 0; i < count; i++) {
      const x = dv.getUint16(o, true), y = dv.getUint16(o + 2, true), len = dv.getUint32(o + 8, true);
      tiles.push({ x, y, blob: new Blob([new Uint8Array(buf, o + 12, len)], { type: 'image/jpeg' }) });
      o += 12 + len;
    }
    // Decode in parallel, draw in order so patches never land on a stale picture.
    const bitmaps = tiles.map((t) => createImageBitmap(t.blob).catch(() => null));
    queue = queue.then(async () => {
      const bmps = await Promise.all(bitmaps);
      if (canvas.width !== fw || canvas.height !== fh) { canvas.width = fw; canvas.height = fh; layout(); }
      bmps.forEach((b, i) => { if (b) { ctx.drawImage(b, tiles[i].x, tiles[i].y); b.close(); } });
      $('#vw-msg').textContent = '';
    });
  }
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return new Uint8Array(e.data)[0] === 0x46 ? onFileChunk(e.data) : onFrame(e.data);
    const msg = JSON.parse(e.data);
    if (msg.type === 'quality') vw.quality = msg;
    if (msg.type === 'displays') renderDisplays(msg);
    if (msg.type.startsWith('fs-') || msg.type.startsWith('file-')) return onFileMessage(msg);
    if (msg.type.startsWith('chat')) return onChatMessage(msg);
    if (msg.type === 'status') {
      if (msg.state === 'waiting-consent') { setStatus('Waiting for client', 'amber'); $('#vw-msg').textContent = 'Waiting for the client to click Allow on their screen…'; }
      if (msg.state === 'live') { vw.control = !!msg.control; $('#vw-control').checked = vw.control; setStatus(vw.control ? 'Controlling' : 'Viewing', 'green'); }
      if (msg.state === 'denied') { setStatus('Declined', 'red'); $('#vw-msg').textContent = 'The client declined the connection.'; }
      if (msg.state === 'offline') { setStatus('Offline', 'red'); $('#vw-msg').textContent = 'The computer went offline.'; }
    }
  };
  ws.onclose = () => { if (vw?.ws === ws && !/Declined|Offline/.test($('#vw-status').textContent)) { setStatus('Disconnected', 'red'); } };
  $('#vw-stage').focus();
}
// ---------- chat ----------
let chatUnread = 0;
function resetChat() {
  $('#ch-list').innerHTML = '';
  $('#vw-chat').classList.add('hidden');
  chatUnread = 0; renderUnread();
}
function renderUnread() {
  const b = $('#vw-chat-unread');
  b.textContent = chatUnread > 9 ? '9+' : String(chatUnread);
  b.classList.toggle('hidden', chatUnread === 0);
}
function openChat(open = true) {
  $('#vw-chat').classList.toggle('hidden', !open);
  if (open) { chatUnread = 0; renderUnread(); const l = $('#ch-list'); l.scrollTop = l.scrollHeight; $('#ch-input').focus(); }
  else $('#vw-stage').focus();
}
function chatLine(m) {
  const mine = m.from === 'tech' && m.name === me?.username;
  const el = document.createElement('div');
  el.className = `ch-msg${mine ? ' mine' : ''}`;
  const who = m.from === 'tech' ? (mine ? 'You' : `${m.name} (technician)`) : (m.name || 'User');
  el.innerHTML = `<span class="who">${esc(who)} · ${esc(new Date(m.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}</span>`;
  el.append(document.createTextNode(m.text));
  return el;
}
function chatNote(text, err = false) {
  const el = document.createElement('div');
  el.className = `ch-note${err ? ' err' : ''}`; el.textContent = text;
  return el;
}
function addChat(el) {
  const l = $('#ch-list');
  const atEnd = l.scrollHeight - l.scrollTop - l.clientHeight < 40;
  l.append(el);
  if (atEnd) l.scrollTop = l.scrollHeight;
}
function onChatMessage(msg) {
  if (msg.type === 'chat-history') {
    $('#ch-list').innerHTML = '';
    if (msg.list.length) addChat(chatNote('Earlier messages'));
    msg.list.forEach((m) => addChat(chatLine(m)));
    if (!msg.supported) addChat(chatNote("This computer's Remora agent is too old for chat. Windows computers update themselves shortly after they reconnect.", true));
  } else if (msg.type === 'chat') {
    addChat(chatLine(msg));
    if (msg.from === 'user') {
      if ($('#vw-chat').classList.contains('hidden')) { chatUnread++; renderUnread(); }
      if (document.hidden) document.title = `💬 ${msg.name || 'User'} · ${brand}`;
    }
  } else if (msg.type === 'chat-note') {
    addChat(chatNote(msg.text, true));
    if ($('#vw-chat').classList.contains('hidden')) openChat(true);
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && vw) document.title = `${vw.m.name} · ${brand}`; });
$('#vw-chat-btn').addEventListener('click', () => openChat($('#vw-chat').classList.contains('hidden')));
$('#ch-close').addEventListener('click', () => openChat(false));
$('#ch-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#ch-input'), text = input.value.trim();
  if (!text) return;
  if (vw?.ws.readyState !== 1) return addChat(chatNote('Not connected. The message was not sent.', true));
  vsend({ type: 'chat', text });
  input.value = '';
});
$('#ch-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#ch-form').requestSubmit(); }
});

// ---------- file transfer ----------
const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
const transfers = new Map(); // id -> transfer
let fp = { path: '', parent: '', entries: [] };
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]).join('');
const FILE_WINDOW = 6, CHUNK = 48 * 1024;

function openFiles(show = true) {
  $('#vw-files').classList.toggle('hidden', !show);
  if (show && !fp.loaded) listDir('');
}
function listDir(path) { vsend({ type: 'fs-list', path }); $('#fp-list').innerHTML = '<p class="muted small fp-note">Loading…</p>'; }
function renderFiles() {
  $('#fp-path').value = fp.path;
  $('#fp-up').disabled = !fp.parent;
  if (fp.error) { $('#fp-list').innerHTML = `<p class="err small fp-row">${esc(fp.error)}</p>`; return; }
  $('#fp-list').innerHTML = fp.entries.map((e, i) => `<div class="fp-row ${e.dir ? 'dir' : ''}" data-i="${i}">
    <span>${e.dir ? '📁' : '📄'}</span><span class="nm" title="${esc(e.name)}">${esc(e.name)}</span>
    ${e.dir ? '' : `<span class="sz">${fmtSize(e.size)}</span><button class="ghost" data-dl="${i}">Download</button>`}</div>`).join('')
    || '<p class="muted small fp-note">This folder is empty.</p>';
}
function joinPath(dir, name) {
  if (dir === '/' || dir === '') return name;
  const sep = dir.includes('\\') || /^[A-Za-z]:/.test(dir) ? '\\' : '/';
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}
function renderTransfers() {
  $('#fp-transfers').innerHTML = [...transfers.values()].slice(-6).reverse().map((t) => {
    const pct = t.size ? Math.round((t.done / t.size) * 100) : (t.state === 'done' ? 100 : 0);
    const label = t.state === 'error' ? `Failed: ${esc(t.error)}` : t.state === 'done' ? (t.dir === 'up' ? `Saved to ${esc(t.path || '')}` : 'Downloaded') : `${pct}% of ${fmtSize(t.size)}`;
    return `<div class="xfer ${t.state === 'error' ? 'err' : ''}">${t.dir === 'up' ? '⬆' : '⬇'} <b>${esc(t.name)}</b> · ${label}
      ${t.state === 'active' ? `<button class="link" data-cancel-x="${t.id}">Cancel</button>` : ''}<div class="bar"><i data-pct="${pct}"></i></div></div>`;
  }).join('');
  $$('#fp-transfers .bar i').forEach((el) => { el.style.width = el.dataset.pct + '%'; }); // CSP blocks inline style attributes
}
function onFileMessage(msg) {
  if (msg.type === 'fs-list-result') {
    fp = { path: msg.path, parent: msg.parent || '', entries: msg.entries || [], error: msg.error, loaded: true };
    return renderFiles();
  }
  const t = transfers.get(msg.id); if (!t) return;
  if (msg.type === 'file-meta') { t.size = msg.size; t.name = msg.name; }
  if (msg.type === 'file-ack') { if (msg.path) t.path = msg.path; t.acked = msg.n; pumpUpload(t); }
  if (msg.type === 'file-error') { t.state = 'error'; t.error = msg.message; }
  if (msg.type === 'file-done') {
    t.state = 'done';
    if (msg.path) t.path = msg.path;
    if (t.dir === 'down') {
      const url = URL.createObjectURL(new Blob(t.chunks));
      const a = Object.assign(document.createElement('a'), { href: url, download: t.name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      t.chunks = null;
    } else if (fp.path) listDir(fp.path);
  }
  renderTransfers();
}
function onFileChunk(buf) {
  const id = new TextDecoder().decode(new Uint8Array(buf, 1, 8));
  const t = transfers.get(id); if (!t || t.dir !== 'down') return;
  t.chunks.push(new Uint8Array(buf, 9)); t.done += buf.byteLength - 9; t.n++;
  vsend({ type: 'file-ack', id, n: t.n });
  renderTransfers();
}
function download(path, name, size) {
  const t = { id: newId(), dir: 'down', name, size, done: 0, n: 0, chunks: [], state: 'active' };
  transfers.set(t.id, t);
  vsend({ type: 'file-get', id: t.id, path });
  renderTransfers();
}
function upload(file) {
  const t = { id: newId(), dir: 'up', name: file.name, size: file.size, file, done: 0, sent: 0, acked: -1, state: 'active', sending: false };
  transfers.set(t.id, t);
  vsend({ type: 'file-put', id: t.id, dir: fp.path, name: file.name, size: file.size });
  renderTransfers();
}
async function pumpUpload(t) {
  if (t.sending || t.state !== 'active') return;
  t.sending = true;
  try {
    while (t.state === 'active' && t.sent * CHUNK < t.size && t.sent - Math.max(t.acked, 0) < FILE_WINDOW) {
      const data = new Uint8Array(await t.file.slice(t.sent * CHUNK, (t.sent + 1) * CHUNK).arrayBuffer());
      const msg = new Uint8Array(9 + data.length);
      msg[0] = 0x46; msg.set(new TextEncoder().encode(t.id), 1); msg.set(data, 9);
      if (vw?.ws.readyState !== 1) break;
      vw.ws.send(msg);
      t.sent++; t.done = Math.min(t.size, t.sent * CHUNK);
    }
  } finally { t.sending = false; }
  renderTransfers();
}
$('#vw-files-btn').addEventListener('click', () => openFiles($('#vw-files').classList.contains('hidden')));
$('#fp-close').addEventListener('click', () => openFiles(false));
$('#fp-up').addEventListener('click', () => fp.parent && listDir(fp.parent));
$('#fp-go').addEventListener('click', () => listDir($('#fp-path').value));
$('#fp-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') listDir(e.target.value); });
$('#fp-list').addEventListener('click', (e) => {
  const row = e.target.closest('.fp-row'); if (!row) return;
  const ent = fp.entries[row.dataset.i];
  if (e.target.dataset.dl !== undefined) return download(joinPath(fp.path, ent.name), ent.name, ent.size);
  if (ent?.dir && e.target.classList.contains('nm')) listDir(joinPath(fp.path, ent.name));
});
$('#fp-upload').addEventListener('click', () => $('#fp-input').click());
$('#fp-input').addEventListener('change', (e) => { [...e.target.files].forEach(upload); e.target.value = ''; });
const panel = $('#vw-files');
panel.addEventListener('dragover', (e) => { e.preventDefault(); panel.classList.add('drop'); });
panel.addEventListener('dragleave', () => panel.classList.remove('drop'));
panel.addEventListener('drop', (e) => { e.preventDefault(); panel.classList.remove('drop'); [...e.dataTransfer.files].forEach(upload); });
$('#fp-transfers').addEventListener('click', (e) => {
  const id = e.target.dataset.cancelX; if (!id) return;
  const t = transfers.get(id); t.state = 'error'; t.error = 'cancelled';
  vsend({ type: 'file-cancel', id }); renderTransfers();
});

function renderDisplays(msg) {
  const sel = $('#vw-display');
  const opts = msg.list.map((d, i) => `<option value="${i}">Monitor ${i + 1} (${d.w}×${d.h})</option>`);
  if (msg.list.length > 1) opts.push('<option value="-1">All screens</option>');
  sel.innerHTML = opts.join('');
  sel.value = String(msg.selected);
  sel.classList.toggle('hidden', msg.list.length < 2);
}
$('#vw-display').addEventListener('change', (e) => { vsend({ type: 'display', index: Number(e.target.value) }); $('#vw-stage').focus(); });

function setStatus(text, color = '') { const s = $('#vw-status'); s.textContent = text; s.className = `pill ${color}`; }
function closeViewer() {
  if (vw) { vw.ws.close(); vw = null; }
  if (document.fullscreenElement) document.exitFullscreen();
  window.close(); // works for tabs this dashboard opened
  // Still here (the tab was opened by hand): show the dashboard instead.
  document.title = brand;
  show('v-app');
  openTab('machines');
}
function layout() {
  const c = $('#vw-canvas');
  c.classList.toggle('fit', !!vw?.fit);
}
const vsend = (o) => vw?.ws.readyState === 1 && vw.ws.send(JSON.stringify(o));
$('#vw-close').addEventListener('click', closeViewer);
$('#vw-fit').addEventListener('click', () => { if (vw) { vw.fit = !vw.fit; $('#vw-fit').textContent = vw.fit ? 'Fit' : 'Actual size'; layout(); } });
$('#vw-full').addEventListener('click', () => $('#v-viewer').requestFullscreen?.());
$('#vw-quality').addEventListener('change', (e) => { vsend({ type: 'quality', preset: e.target.value }); $('#vw-stage').focus(); });
$('#vw-control').addEventListener('change', (e) => { vsend({ type: 'control', on: e.target.checked }); $('#vw-stage').focus(); });
$('#vw-combo').addEventListener('change', (e) => { if (e.target.value) vsend({ type: 'key-combo', combo: e.target.value }); e.target.value = ''; $('#vw-stage').focus(); });
$('#vw-paste').addEventListener('click', guard(async () => {
  const text = await navigator.clipboard.readText();
  if (text) vsend({ type: 'input', kind: 'text', text: text.slice(0, 1000) });
  $('#vw-stage').focus();
}));

const canvasEl = $('#vw-canvas');
function pos(e) {
  const r = canvasEl.getBoundingClientRect();
  return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
}
let moveQueued = null;
canvasEl.addEventListener('mousemove', (e) => {
  if (!vw?.control) return;
  const first = !moveQueued; moveQueued = pos(e);
  if (first) requestAnimationFrame(() => { vsend({ type: 'input', kind: 'mm', ...moveQueued }); moveQueued = null; });
});
canvasEl.addEventListener('mousedown', (e) => { if (vw?.control) { e.preventDefault(); $('#vw-stage').focus(); vsend({ type: 'input', kind: 'md', b: e.button, ...pos(e) }); } });
canvasEl.addEventListener('mouseup', (e) => { if (vw?.control) { e.preventDefault(); vsend({ type: 'input', kind: 'mu', b: e.button, ...pos(e) }); } });
canvasEl.addEventListener('contextmenu', (e) => { if (vw?.control) e.preventDefault(); });
canvasEl.addEventListener('wheel', (e) => { if (vw?.control) { e.preventDefault(); vsend({ type: 'input', kind: 'wheel', dy: Math.sign(e.deltaY) * Math.max(1, Math.round(Math.abs(e.deltaY) / 100)) }); } }, { passive: false });
const stage = $('#vw-stage');
stage.addEventListener('keydown', (e) => { if (vw?.control && e.code) { e.preventDefault(); vsend({ type: 'input', kind: 'kd', code: e.code }); } });
stage.addEventListener('keyup', (e) => { if (vw?.control && e.code) { e.preventDefault(); vsend({ type: 'input', kind: 'ku', code: e.code }); } });

boot().catch((e) => toast(e.message, true));
