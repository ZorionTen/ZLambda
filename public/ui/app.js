/* ZLAMBDA Admin Console — vanilla ES module, zero dependencies, strict monochrome UI. */

const POLL_MS = 5000;
const CONFIRM_MS = 5000;
const DASH = '—';
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const STATUS_ORDER = { running: 0, restarting: 1, error: 2, exited: 3, stopped: 4, unknown: 5 };
const SUBMIT_LABEL = 'DEPLOY / REPLACE';

const app = document.getElementById('app');
if (!app) throw new Error('ZLAMBDA: missing #app root element');

/* ------------------------------------------------------------------ */
/* Session cookie API                                                  */
/* ------------------------------------------------------------------ */

class AuthError extends Error {
  constructor(message = 'unauthorized') {
    super(message);
    this.name = 'AuthError';
  }
}

class ApiError extends Error {
  constructor(message, code = '', status = 0) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { Accept: 'application/json' };
  const init = { method, headers, cache: 'no-store', credentials: 'same-origin', redirect: 'error' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error('NETWORK ERROR — COULD NOT REACH SERVER');
  }
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  const code = data && typeof data.error === 'string' ? data.error : '';
  if (res.status === 401) throw new AuthError(code || 'unauthorized');
  if (!res.ok) {
    const message = code
      || (data && typeof data.message === 'string' && data.message ? data.message : '')
      || `HTTP ${res.status}`;
    throw new ApiError(message, code, res.status);
  }
  if (data === null || typeof data !== 'object') throw new Error('INVALID RESPONSE FROM SERVER');
  return data;
}

/* ------------------------------------------------------------------ */
/* DOM helpers                                                         */
/* ------------------------------------------------------------------ */

function appendChildren(node, children) {
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(node, child);
      continue;
    }
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  appendChildren(node, children);
  return node;
}

/* ------------------------------------------------------------------ */
/* Icons (inline SVG, inherited currentColor)                          */
/* ------------------------------------------------------------------ */

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_SHAPES = {
  dashboard: [
    ['rect', { x: 3, y: 3, width: 7, height: 7 }],
    ['rect', { x: 14, y: 3, width: 7, height: 7 }],
    ['rect', { x: 14, y: 14, width: 7, height: 7 }],
    ['rect', { x: 3, y: 14, width: 7, height: 7 }],
  ],
  database: [
    ['ellipse', { cx: 12, cy: 5, rx: 8, ry: 3 }],
    ['path', { d: 'M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5' }],
    ['path', { d: 'M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6' }],
  ],
  refresh: [
    ['path', { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }],
    ['path', { d: 'M3 3v5h5' }],
    ['path', { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' }],
    ['path', { d: 'M16 16h5v5' }],
  ],
  logout: [
    ['path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }],
    ['path', { d: 'M16 17l5-5-5-5' }],
    ['path', { d: 'M21 12H9' }],
  ],
  'sign-in': [
    ['path', { d: 'M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4' }],
    ['path', { d: 'M10 17l5-5-5-5' }],
    ['path', { d: 'M15 12H3' }],
  ],
  upload: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['path', { d: 'M17 8l-5-5-5 5' }],
    ['path', { d: 'M12 3v12' }],
  ],
  edit: [
    ['path', { d: 'M12 20h9' }],
    ['path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' }],
  ],
  trash: [
    ['path', { d: 'M3 6h18' }],
    ['path', { d: 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2' }],
    ['path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }],
    ['path', { d: 'M10 11v6' }],
    ['path', { d: 'M14 11v6' }],
  ],
  'external-link': [
    ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }],
    ['path', { d: 'M15 3h6v6' }],
    ['path', { d: 'M10 14L21 3' }],
  ],
  server: [
    ['rect', { x: 2, y: 2, width: 20, height: 8, rx: 2 }],
    ['rect', { x: 2, y: 14, width: 20, height: 8, rx: 2 }],
    ['path', { d: 'M6 6h.01' }],
    ['path', { d: 'M6 18h.01' }],
  ],
  activity: [
    ['path', { d: 'M22 12h-4l-3 9L9 3l-3 9H2' }],
  ],
  cpu: [
    ['rect', { x: 4, y: 4, width: 16, height: 16, rx: 2 }],
    ['rect', { x: 9, y: 9, width: 6, height: 6 }],
    ['path', { d: 'M9 1v3' }],
    ['path', { d: 'M15 1v3' }],
    ['path', { d: 'M9 20v3' }],
    ['path', { d: 'M15 20v3' }],
    ['path', { d: 'M20 9h3' }],
    ['path', { d: 'M20 15h3' }],
    ['path', { d: 'M1 9h3' }],
    ['path', { d: 'M1 15h3' }],
  ],
  'hard-drive': [
    ['path', { d: 'M22 12H2' }],
    ['path', { d: 'M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z' }],
    ['path', { d: 'M6 16h.01' }],
    ['path', { d: 'M10 16h.01' }],
  ],
  clock: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M12 6v6l4 2' }],
  ],
  'alert-triangle': [
    ['path', { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' }],
    ['path', { d: 'M12 9v4' }],
    ['path', { d: 'M12 17h.01' }],
  ],
  'check-circle': [
    ['path', { d: 'M22 11.08V12a10 10 0 1 1-5.93-9.14' }],
    ['path', { d: 'M22 4L12 14.01l-3-3' }],
  ],
  'x-circle': [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M15 9l-6 6' }],
    ['path', { d: 'M9 9l6 6' }],
  ],
  key: [
    ['circle', { cx: 7.5, cy: 15.5, r: 5.5 }],
    ['path', { d: 'M21 2l-9.6 9.6' }],
    ['path', { d: 'M15.5 7.5l3 3L22 7l-3-3' }],
  ],
  table: [
    ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }],
    ['path', { d: 'M3 9h18' }],
    ['path', { d: 'M3 15h18' }],
    ['path', { d: 'M12 3v18' }],
  ],
  zap: [
    ['path', { d: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z' }],
  ],
  shield: [
    ['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }],
    ['path', { d: 'M9 12l2 2 4-4' }],
  ],
  layers: [
    ['path', { d: 'M12 2L2 7l10 5 10-5-10-5z' }],
    ['path', { d: 'M2 12l10 5 10-5' }],
    ['path', { d: 'M2 17l10 5 10-5' }],
  ],
  terminal: [
    ['path', { d: 'M4 17l6-6-6-6' }],
    ['path', { d: 'M12 19h8' }],
  ],
  'chevron-right': [
    ['path', { d: 'M9 18l6-6-6-6' }],
  ],
  unknown: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M12 8v4' }],
    ['path', { d: 'M12 16h.01' }],
  ],
};

function icon(name, className = '') {
  const shapes = ICON_SHAPES[name] || ICON_SHAPES.unknown;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', className ? `icon ${className}` : 'icon');
  for (const [tag, attrs] of shapes) {
    const shape = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, String(value));
    svg.append(shape);
  }
  return svg;
}

function setButtonLabel(btn, iconName, label) {
  btn.replaceChildren(icon(iconName), el('span', { class: 'btn-label' }, label));
}

function iconButton(attrs, iconName, label) {
  const btn = el('button', attrs);
  setButtonLabel(btn, iconName, label);
  return btn;
}

function setAlert(node, message) {
  if (!node) return;
  if (!message) {
    node.replaceChildren();
    return;
  }
  node.replaceChildren(icon('alert-triangle'), el('span', { class: 'alert-text' }, message));
}

/* ------------------------------------------------------------------ */
/* Formatters                                                          */
/* ------------------------------------------------------------------ */

function toFinite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function fmtNum(value) {
  const n = toFinite(value);
  return n === null ? DASH : String(n);
}

function fmtInt(value) {
  const n = toFinite(value);
  return n === null ? DASH : String(Math.round(n));
}

function fmtBytes(value) {
  const n = toFinite(value);
  if (n === null) return DASH;
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs < 1024) return `${sign}${Math.round(abs)} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = abs / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = v >= 100 ? 0 : 1;
  return `${sign}${v.toFixed(digits)} ${units[i]}`;
}

function fmtCpu(value) {
  const n = toFinite(value);
  return n === null ? DASH : `${n.toFixed(1)}%`;
}

function fmtRatePct(value) {
  const n = toFinite(value);
  return n === null ? DASH : `${(n * 100).toFixed(1)}%`;
}

function fmtMs(value) {
  const n = toFinite(value);
  if (n === null) return DASH;
  return `${Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1)} MS`;
}

function fmtDurationMs(value) {
  const n = toFinite(value);
  if (n === null || n < 0) return DASH;
  if (n < 1000) return `${Math.round(n)}MS`;
  const sec = n / 1000;
  if (sec < 60) return `${Number(sec.toFixed(1))}S`;
  const min = sec / 60;
  if (min < 60) return `${Number(min.toFixed(1))}M`;
  return `${Number((min / 60).toFixed(1))}H`;
}

function fmtUptime(value) {
  const n = toFinite(value);
  if (n === null || n < 0) return DASH;
  const total = Math.floor(n);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function fmtTime(value) {
  if (value === null || value === undefined || value === '') return DASH;
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return String(value);
  const iso = dt.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}Z`;
}

function fmtClock(date) {
  return `${date.toISOString().slice(11, 19)}Z`;
}

function fmtText(value) {
  return value === null || value === undefined || value === '' ? DASH : String(value);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/* ------------------------------------------------------------------ */
/* Status helpers                                                      */
/* ------------------------------------------------------------------ */

function normalizeStatus(status) {
  const s = typeof status === 'string' ? status.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(STATUS_ORDER, s) ? s : 'unknown';
}

function statusBadge(status) {
  const key = normalizeStatus(status);
  const label = typeof status === 'string' && status.trim() ? status.trim().toUpperCase() : 'UNKNOWN';
  return el('span', { class: `badge badge-${key}` }, label);
}

const STATUS_ICONS = { info: 'activity', ok: 'check-circle', error: 'x-circle' };

function setStatus(node, message, kind = 'info') {
  if (!node) return;
  node.className = message ? `status-region status-${kind}` : 'status-region';
  if (!message) {
    node.replaceChildren();
    return;
  }
  node.replaceChildren(icon(STATUS_ICONS[kind] || 'activity'), el('span', { class: 'status-text' }, message));
}

/* ------------------------------------------------------------------ */
/* Module state                                                        */
/* ------------------------------------------------------------------ */

let authGen = 0;
let renderSeq = 0;
let shell = null;
let dash = null;
let services = null;

function stopDashboard() {
  if (!dash) return;
  const d = dash;
  dash = null;
  d.alive = false;
  if (d.timer !== null) {
    clearInterval(d.timer);
    d.timer = null;
  }
}

function teardownView() {
  stopDashboard();
  renderSeq += 1;
  if (services) {
    disarmDelete(services);
    services = null;
  }
}

/* ------------------------------------------------------------------ */
/* Login                                                               */
/* ------------------------------------------------------------------ */

function showLogin(message = '') {
  authGen += 1;
  teardownView();
  shell = null;
  document.title = 'LOGIN · ZLAMBDA';
  app.replaceChildren(buildLoginView(message));
}

function loginErrorMessage(err) {
  if (err instanceof AuthError) return 'ACCESS DENIED — INVALID EMAIL OR PASSWORD';
  const code = err && typeof err.code === 'string' ? err.code : '';
  const message = err && err.message ? String(err.message) : 'UNKNOWN ERROR';
  if (code === 'too_many_attempts' || (err && err.status === 429) || /too many/i.test(message)) {
    return 'TOO MANY ATTEMPTS — TRY AGAIN LATER';
  }
  return `LOGIN FAILED: ${message}`;
}

function buildLoginView(message) {
  const errorBox = el('div', { class: 'alert alert-error', id: 'login-error', role: 'alert' });
  if (message) setAlert(errorBox, message);

  const emailInput = el('input', {
    id: 'login-email',
    name: 'email',
    type: 'email',
    class: 'input',
    autocomplete: 'username',
    inputmode: 'email',
    autocapitalize: 'none',
    spellcheck: 'false',
    placeholder: 'you@example.com',
    maxlength: '254',
    required: true,
    'aria-describedby': 'login-help',
  });

  const passwordInput = el('input', {
    id: 'login-password',
    name: 'password',
    type: 'password',
    class: 'input',
    autocomplete: 'current-password',
    required: true,
  });

  const controls = [emailInput, passwordInput];
  const submit = iconButton({ type: 'submit', class: 'btn btn-primary btn-block', id: 'login-submit' }, 'sign-in', 'SIGN IN');

  const form = el('form', { id: 'login-form', class: 'login-form', novalidate: true },
    el('div', { class: 'field' },
      el('label', { for: 'login-email' }, 'EMAIL'),
      emailInput,
      el('p', { class: 'help help-icon', id: 'login-help' }, icon('shield'), el('span', {}, 'USE YOUR ZLAMBDA ACCOUNT — THE SESSION COOKIE IS HTTPONLY.')),
    ),
    el('div', { class: 'field' },
      el('label', { for: 'login-password' }, icon('key'), 'PASSWORD'),
      passwordInput,
    ),
    errorBox,
    submit,
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (form.dataset.busy === '1') return;
    setAlert(errorBox, '');
    const email = emailInput.value.trim();
    const password = passwordInput.value;
    if (!email) {
      setAlert(errorBox, 'EMAIL IS REQUIRED');
      emailInput.focus();
      return;
    }
    if (!password) {
      setAlert(errorBox, 'PASSWORD IS REQUIRED');
      passwordInput.focus();
      return;
    }
    form.dataset.busy = '1';
    for (const control of controls) control.disabled = true;
    submit.disabled = true;
    setButtonLabel(submit, 'sign-in', 'SIGNING IN…');
    try {
      await api('/auth/login', { method: 'POST', body: { email, password } });
      if (!form.isConnected) return;
      passwordInput.value = '';
      enterApp();
      return;
    } catch (err) {
      if (!form.isConnected) return;
      setAlert(errorBox, loginErrorMessage(err));
    }
    form.dataset.busy = '0';
    for (const control of controls) control.disabled = false;
    submit.disabled = false;
    setButtonLabel(submit, 'sign-in', 'SIGN IN');
    if (!emailInput.value.trim()) emailInput.focus();
    else {
      passwordInput.focus();
      passwordInput.select();
    }
  });

  const wrap = el('div', { class: 'login-wrap' },
    el('div', { class: 'login-brand' },
      el('span', { class: 'logo' }, icon('zap'), 'ZLAMBDA'),
      el('span', { class: 'login-brand-sub' }, 'ADMIN CONSOLE // DYNAMIC RELEASE GATEWAY'),
    ),
    el('section', { class: 'panel login-panel', 'aria-labelledby': 'login-title' },
      el('h1', { id: 'login-title' }, 'LOGIN'),
      el('p', { class: 'login-sub' }, 'SIGN IN WITH YOUR ACCOUNT.'),
      form,
    ),
    el('p', { class: 'login-foot' }, 'ZLAMBDA // DYNAMIC RELEASE GATEWAY · MCP: /mcp'),
  );

  return el('div', { class: 'login-screen' }, wrap);
}

async function boot() {
  app.replaceChildren(el('div', { class: 'boot-screen' }, icon('refresh'), el('span', {}, 'CHECKING SESSION…')));
  try {
    await api('/auth/me');
    enterApp();
  } catch (err) {
    if (err instanceof AuthError) showLogin('');
    else showLogin(`SESSION CHECK FAILED: ${err && err.message ? err.message : 'UNKNOWN ERROR'}`);
  }
}

/* ------------------------------------------------------------------ */
/* Shell + routing                                                     */
/* ------------------------------------------------------------------ */

function enterApp() {
  authGen += 1;
  teardownView();
  buildShell();
  if (!hashView(location.hash)) {
    try {
      history.replaceState(null, '', '#/dashboard');
    } catch {
      location.hash = '#/dashboard';
    }
  }
  renderRoute();
}

function buildShell() {
  const dashLink = el('a', { class: 'nav-tab', href: '#/dashboard', 'data-view': 'dashboard' }, icon('dashboard'), 'DASHBOARD');
  const servicesLink = el('a', { class: 'nav-tab', href: '#/services', 'data-view': 'services' }, icon('layers'), 'MANAGE SERVICES');
  const logoutBtn = iconButton({ type: 'button', class: 'btn btn-light', id: 'logout-btn' }, 'logout', 'LOGOUT');
  logoutBtn.addEventListener('click', async () => {
    if (logoutBtn.dataset.busy === '1') return;
    logoutBtn.dataset.busy = '1';
    logoutBtn.disabled = true;
    setButtonLabel(logoutBtn, 'logout', 'LOGGING OUT…');
    try {
      await api('/auth/logout', { method: 'POST' });
    } catch {
      /* still clear the UI and return to the login screen */
    }
    logoutBtn.disabled = false;
    setButtonLabel(logoutBtn, 'logout', 'LOGOUT');
    delete logoutBtn.dataset.busy;
    showLogin('');
  });

  const header = el('header', { class: 'site-header' },
    el('div', { class: 'header-inner' },
      el('a', { class: 'logo', href: '#/dashboard', 'aria-label': 'ZLAMBDA dashboard' }, icon('zap'), 'ZLAMBDA'),
      el('nav', { class: 'nav', 'aria-label': 'Primary' }, dashLink, servicesLink),
      el('div', { class: 'header-right' },
        el('span', { class: 'admin-tag' }, icon('shield'), 'ADMIN'),
        logoutBtn,
      ),
    ),
  );

  const view = el('main', { class: 'view', id: 'view' });
  view.addEventListener('click', (event) => {
    if (!services || !services.armedBtn) return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const inside = path.includes(services.armedBtn)
      || (event.target instanceof Node && services.armedBtn.contains(event.target));
    if (!inside) disarmDelete(services);
  });

  const footer = el('footer', { class: 'site-footer' },
    el('div', { class: 'site-footer-inner' },
      el('span', {}, 'ZLAMBDA // DYNAMIC RELEASE GATEWAY'),
      el('span', {}, 'MCP: /mcp'),
    ),
  );

  shell = { dashLink, servicesLink, view };
  app.replaceChildren(el('div', { class: 'app' }, header, view, footer));
}

function hashView(hash) {
  if (hash === '#/dashboard') return 'dashboard';
  if (hash === '#/services') return 'services';
  return null;
}

function syncNav(view) {
  if (!shell) return;
  const entries = [['dashboard', shell.dashLink], ['services', shell.servicesLink]];
  for (const [name, link] of entries) {
    const active = name === view;
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function renderRoute() {
  if (!shell) return;
  let view = hashView(location.hash);
  if (!view) {
    view = 'dashboard';
    try {
      history.replaceState(null, '', '#/dashboard');
    } catch {
      location.hash = '#/dashboard';
      return;
    }
  }
  teardownView();
  const seq = renderSeq;
  syncNav(view);
  if (view === 'dashboard') {
    document.title = 'DASHBOARD · ZLAMBDA';
    setupDashboard(seq);
  } else {
    document.title = 'MANAGE SERVICES · ZLAMBDA';
    setupServices(seq);
  }
}

function sessionExpired() {
  showLogin('SESSION EXPIRED — SIGN IN AGAIN');
}

/* ------------------------------------------------------------------ */
/* Dashboard                                                           */
/* ------------------------------------------------------------------ */

function isStaleDashboard(d, seq) {
  return dash !== d || !d.alive || d.seq !== seq || seq !== renderSeq;
}

function buildMetricGrid(defs, label) {
  const refs = {};
  const grid = el('section', { class: 'metrics', 'aria-label': label });
  for (const def of defs) {
    const value = el('div', { class: 'metric-value' }, DASH);
    const sub = el('div', { class: 'metric-sub' }, def.sub);
    grid.append(el('article', { class: 'metric-card' },
      el('div', { class: 'metric-label' }, icon(def.icon), def.label),
      value,
      sub,
    ));
    refs[def.key] = { value, sub };
  }
  return { grid, refs };
}

function setupDashboard(seq) {
  const refreshBtn = iconButton({ type: 'button', class: 'btn btn-light', id: 'dash-refresh' }, 'refresh', 'REFRESH');
  const updatedEl = el('span', { class: 'updated-tag', id: 'dash-updated' }, 'LAST UPDATED —');
  const statusEl = el('div', { class: 'status-region', id: 'dash-status', role: 'status', 'aria-live': 'polite' });

  const pageHead = el('div', { class: 'page-head' },
    el('div', {},
      el('h1', { class: 'page-title' }, icon('dashboard'), 'DASHBOARD'),
      el('p', { class: 'page-sub' }, 'SERVICE METRICS + RUNNING SERVICES'),
    ),
    el('div', { class: 'page-actions' }, updatedEl, refreshBtn),
  );

  const serviceCards = buildMetricGrid([
    { key: 'running', label: 'RUNNING', icon: 'activity', sub: 'SERVICES ONLINE' },
    { key: 'cpu', label: 'CPU', icon: 'cpu', sub: 'TOTAL SERVICE CPU' },
    { key: 'memory', label: 'MEMORY', icon: 'hard-drive', sub: 'TOTAL SERVICE MEMORY' },
    { key: 'control', label: 'CONTROL PLANE', icon: 'server', sub: 'RSS MEMORY' },
    { key: 'restarts', label: 'RESTARTS', icon: 'refresh', sub: 'ALL SERVICES' },
    { key: 'uptime', label: 'UPTIME', icon: 'clock', sub: 'CONTROL PLANE' },
  ], 'Service metrics');
  const cardRefs = serviceCards.refs;
  const cardsGrid = serviceCards.grid;

  const tbody = el('tbody');
  const table = el('table', { class: 'data-table table-dashboard', 'aria-labelledby': 'dash-services-title' },
    el('thead', {},
      el('tr', {},
        ['ROUTE', 'REPO', 'STATUS', 'PORT', 'PID', 'CPU', 'MEMORY', 'UPTIME', 'RESTARTS'].map((heading) =>
          el('th', { scope: 'col' }, heading)),
      ),
    ),
    tbody,
  );
  const servicesPanel = el('section', { class: 'panel', 'aria-labelledby': 'dash-services-title' },
    el('div', { class: 'panel-head' },
      el('h2', { id: 'dash-services-title' }, icon('server'), 'RUNNING SERVICES'),
    ),
    el('div', { class: 'table-wrap' }, table),
  );

  const dbCards = buildMetricGrid([
    { key: 'dbCalls', label: 'DB CALLS', icon: 'activity', sub: 'NO DATA' },
    { key: 'cacheRate', label: 'CACHE HIT RATE', icon: 'zap', sub: 'NO DATA' },
    { key: 'cacheEntries', label: 'CACHE ENTRIES', icon: 'layers', sub: 'NO DATA' },
    { key: 'firestore', label: 'FIRESTORE CALLS', icon: 'database', sub: 'NO DATA' },
    { key: 'dbLatency', label: 'AVG DB LATENCY', icon: 'clock', sub: 'NO DATA' },
    { key: 'dbErrors', label: 'DB ERRORS', icon: 'alert-triangle', sub: 'NO DATA' },
  ], 'Database metrics');

  const dbTbody = el('tbody');
  const dbTable = el('table', { class: 'data-table table-db', 'aria-labelledby': 'db-ops-title' },
    el('thead', {},
      el('tr', {},
        ['OPERATION', 'CALLS', 'ERRORS', 'AVG MS', 'MAX MS'].map((heading) => el('th', { scope: 'col' }, heading)),
      ),
    ),
    dbTbody,
  );
  const dbPanel = el('section', { class: 'panel', id: 'db-ops-panel', 'aria-labelledby': 'db-ops-title' },
    el('div', { class: 'panel-head' },
      el('h2', { id: 'db-ops-title' }, icon('table'), 'DATABASE OPERATIONS'),
    ),
    el('div', { class: 'table-wrap' }, dbTable),
  );

  const dbSection = el('section', { class: 'db-section', id: 'db-section', 'aria-labelledby': 'db-title' },
    el('div', { class: 'section-head' },
      el('h2', { class: 'section-title', id: 'db-title' }, icon('database'), 'DATABASE ACTIVITY'),
      el('p', { class: 'section-sub' }, 'Z-LAMBDA DB LAYER // FIRESTORE CACHE + TELEMETRY // SINCE START'),
    ),
    dbCards.grid,
    dbPanel,
  );

  shell.view.replaceChildren(pageHead, statusEl, cardsGrid, servicesPanel, dbSection);

  const d = {
    seq,
    alive: true,
    timer: null,
    inFlight: null,
    metrics: null,
    routes: null,
    routesError: null,
    updated: null,
    cardRefs,
    dbCardRefs: dbCards.refs,
    tbody,
    dbTbody,
    updatedEl,
    statusEl,
    refreshBtn,
  };
  dash = d;

  refreshBtn.addEventListener('click', () => requestDashboardRefresh(d, true));

  renderDashboardCards(d);
  renderDashboardDatabase(d);
  renderDashboardRoutes(d);
  renderUpdated(d);

  d.timer = window.setInterval(() => {
    if (dash !== d || !d.alive) {
      clearInterval(d.timer);
      return;
    }
    requestDashboardRefresh(d, false);
  }, POLL_MS);

  requestDashboardRefresh(d, false);
}

function setDashBusy(d, busy) {
  if (!d.refreshBtn) return;
  d.refreshBtn.disabled = busy;
  setButtonLabel(d.refreshBtn, 'refresh', busy ? 'REFRESHING…' : 'REFRESH');
}

function requestDashboardRefresh(d, manual) {
  if (dash !== d || !d.alive) return;
  if (manual) setDashBusy(d, true);
  if (d.inFlight) {
    if (manual) {
      d.inFlight.finally(() => {
        if (dash === d) setDashBusy(d, false);
      });
    }
    return;
  }
  const run = runDashboardRefresh(d)
    .catch(() => {})
    .finally(() => {
      if (d.inFlight === run) d.inFlight = null;
      if (dash === d) setDashBusy(d, false);
    });
  d.inFlight = run;
}

async function runDashboardRefresh(d) {
  const seq = renderSeq;
  const [metricsRes, routesRes] = await Promise.allSettled([
    api('/_admin/metrics'),
    api('/_admin/routes'),
  ]);
  if (isStaleDashboard(d, seq)) return;

  for (const result of [metricsRes, routesRes]) {
    if (result.status === 'rejected' && result.reason instanceof AuthError) {
      sessionExpired();
      return;
    }
  }

  const errors = [];
  let anyOk = false;

  if (metricsRes.status === 'fulfilled') {
    d.metrics = isObject(metricsRes.value) ? metricsRes.value : null;
    anyOk = true;
  } else {
    d.metrics = null;
    const msg = metricsRes.reason && metricsRes.reason.message ? metricsRes.reason.message : 'UNKNOWN ERROR';
    errors.push(`METRICS: ${msg}`);
  }

  if (routesRes.status === 'fulfilled') {
    const payload = routesRes.value;
    d.routes = Array.isArray(payload.routes) ? payload.routes.filter(isObject) : [];
    d.routesError = null;
    anyOk = true;
  } else {
    d.routesError = routesRes.reason && routesRes.reason.message ? routesRes.reason.message : 'UNKNOWN ERROR';
    errors.push(`ROUTES: ${d.routesError}`);
  }

  if (anyOk) d.updated = new Date();

  renderDashboardCards(d);
  renderDashboardDatabase(d);
  renderDashboardRoutes(d);
  renderUpdated(d);

  if (errors.length > 0) setStatus(d.statusEl, `REFRESH FAILED: ${errors.join(' · ')}`, 'error');
  else setStatus(d.statusEl, '', '');
}

function renderDashboardCards(d) {
  const m = isObject(d.metrics) ? d.metrics : null;
  let values;
  let runningSub = 'SERVICES ONLINE';
  let controlSub = 'RSS MEMORY';

  if (!m) {
    values = { running: DASH, cpu: DASH, memory: DASH, control: DASH, restarts: DASH, uptime: DASH };
    runningSub = 'NO DATA';
  } else {
    const totals = isObject(m.totals) ? m.totals : {};
    const cp = isObject(m.controlPlane) ? m.controlPlane : {};
    const serviceList = Array.isArray(m.services) ? m.services : [];
    let restartSum = 0;
    for (const svc of serviceList) {
      if (!isObject(svc)) continue;
      const n = toFinite(svc.restarts);
      if (n !== null) restartSum += n;
    }
    values = {
      running: `${fmtInt(totals.running)}/${fmtInt(totals.services)}`,
      cpu: fmtCpu(totals.cpuPercent),
      memory: fmtBytes(totals.memoryBytes),
      control: fmtBytes(cp.rssBytes),
      restarts: String(Math.round(restartSum)),
      uptime: fmtUptime(m.uptimeSeconds),
    };
    const pid = toFinite(cp.pid);
    if (pid !== null) controlSub = `RSS · PID ${Math.round(pid)}`;
  }

  for (const key of Object.keys(d.cardRefs)) {
    d.cardRefs[key].value.textContent = values[key];
  }
  d.cardRefs.running.sub.textContent = runningSub;
  d.cardRefs.control.sub.textContent = controlSub;
}

function renderDashboardDatabase(d) {
  const m = isObject(d.metrics) ? d.metrics : null;
  const db = m && isObject(m.database) ? m.database : null;
  const refs = d.dbCardRefs;

  if (!db) {
    for (const key of Object.keys(refs)) {
      refs[key].value.textContent = DASH;
      refs[key].sub.textContent = 'NO DATA';
    }
  } else {
    const cache = isObject(db.cache) ? db.cache : {};
    const firestore = isObject(db.firestore) ? db.firestore : {};
    const latency = isObject(db.latency) ? db.latency : {};

    refs.dbCalls.value.textContent = fmtInt(db.requests);
    refs.dbCalls.sub.textContent = `${fmtInt(db.errors)} ERRORS`;

    refs.cacheRate.value.textContent = fmtRatePct(cache.hitRate);
    refs.cacheRate.sub.textContent = `${fmtInt(cache.hits)} HITS / ${fmtInt(cache.misses)} MISSES`;

    refs.cacheEntries.value.textContent = `${fmtInt(cache.entries)}/${fmtInt(cache.maxEntries)}`;
    refs.cacheEntries.sub.textContent = `TTL ${fmtDurationMs(cache.ttlMs)}`;

    refs.firestore.value.textContent = fmtInt(firestore.total);
    refs.firestore.sub.textContent = `${fmtInt(firestore.reads)} READS / ${fmtInt(firestore.writes)} WRITES`;

    refs.dbLatency.value.textContent = fmtMs(latency.avgMs);
    const maxMs = toFinite(latency.maxMs);
    refs.dbLatency.sub.textContent = maxMs === null ? 'MAX —' : `MAX ${fmtMs(maxMs)}`;

    refs.dbErrors.value.textContent = fmtInt(db.errors);
    refs.dbErrors.sub.textContent = 'SINCE START';
  }

  const tbody = d.dbTbody;
  tbody.replaceChildren();

  const ops = db && isObject(db.operations) ? db.operations : null;
  const rows = [];
  if (ops) {
    for (const [name, value] of Object.entries(ops)) {
      if (typeof name !== 'string' || name === '' || !isObject(value)) continue;
      const calls = toFinite(value.calls);
      rows.push({
        name,
        calls: value.calls,
        errors: value.errors,
        avgMs: value.avgMs,
        maxMs: value.maxMs,
        sortCalls: calls === null ? 0 : calls,
      });
    }
  }
  rows.sort((a, b) => {
    if (b.sortCalls !== a.sortCalls) return b.sortCalls - a.sortCalls;
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
  });

  if (rows.length === 0) {
    const message = db ? 'NO DATABASE ACTIVITY YET.' : 'DATABASE METRICS UNAVAILABLE';
    tbody.append(el('tr', { class: 'empty-row' },
      el('td', { colspan: '5' },
        el('div', { class: 'empty-state' },
          icon('database', 'icon-xl'),
          el('p', { class: 'empty-text' }, message),
        ),
      ),
    ));
    return;
  }

  for (const op of rows) {
    tbody.append(el('tr', {},
      el('td', { class: 'cell-op' }, op.name),
      el('td', {}, fmtInt(op.calls)),
      el('td', {}, fmtInt(op.errors)),
      el('td', {}, fmtMs(op.avgMs)),
      el('td', {}, fmtMs(op.maxMs)),
    ));
  }
}

function renderUpdated(d) {
  d.updatedEl.textContent = d.updated ? `LAST UPDATED ${fmtClock(d.updated)}` : 'LAST UPDATED —';
}

function routeLink(route) {
  const value = typeof route === 'string' ? route : '';
  if (/^\/(?!\/)/.test(value)) {
    return el('a', { class: 'route-link', href: value, target: '_blank', rel: 'noopener noreferrer' }, icon('external-link'), value);
  }
  return el('span', { class: 'route-text' }, fmtText(route));
}

function renderDashboardRoutes(d) {
  const tbody = d.tbody;
  tbody.replaceChildren();

  if (d.routes === null) {
    const message = d.routesError ? `ROUTES UNAVAILABLE — ${d.routesError}` : 'LOADING SERVICES…';
    tbody.append(el('tr', { class: 'empty-row' }, el('td', { colspan: '9' }, message)));
    return;
  }

  if (d.routes.length === 0) {
    const goBtn = iconButton({ type: 'button', class: 'btn btn-primary', id: 'go-services' }, 'chevron-right', 'GO TO MANAGE SERVICES');
    goBtn.addEventListener('click', () => {
      location.hash = '#/services';
    });
    tbody.append(el('tr', { class: 'empty-row' },
      el('td', { colspan: '9' },
        el('div', { class: 'empty-state' },
          icon('server', 'icon-xl'),
          el('p', { class: 'empty-text' }, 'NO SERVICES DEPLOYED. GO TO MANAGE SERVICES TO DEPLOY YOUR FIRST RELEASE.'),
          goBtn,
        ),
      ),
    ));
    return;
  }

  const metricByRoute = new Map();
  if (isObject(d.metrics) && Array.isArray(d.metrics.services)) {
    for (const svc of d.metrics.services) {
      if (isObject(svc) && typeof svc.route === 'string') metricByRoute.set(svc.route, svc);
    }
  }

  const sorted = d.routes.slice().sort((a, b) => {
    const oa = STATUS_ORDER[normalizeStatus(a.status)];
    const ob = STATUS_ORDER[normalizeStatus(b.status)];
    if (oa !== ob) return oa - ob;
    return String(a.route === undefined || a.route === null ? '' : a.route)
      .localeCompare(String(b.route === undefined || b.route === null ? '' : b.route));
  });

  for (const route of sorted) {
    const ms = typeof route.route === 'string' ? metricByRoute.get(route.route) || null : null;
    const statusCell = el('td', {}, statusBadge(route.status));
    if (typeof route.error === 'string' && route.error) {
      statusCell.append(el('div', { class: 'cell-sub cell-error' }, route.error));
    }
    tbody.append(el('tr', {},
      el('td', { class: 'cell-route' }, routeLink(route.route)),
      el('td', {}, `${fmtText(route.repo)}:${fmtText(route.tag)}`),
      statusCell,
      el('td', {}, fmtText(route.port)),
      el('td', {}, fmtText(route.pid)),
      el('td', {}, ms ? fmtCpu(ms.cpuPercent) : DASH),
      el('td', {}, ms ? fmtBytes(ms.memoryBytes) : DASH),
      el('td', {}, ms ? fmtUptime(ms.uptimeSeconds) : DASH),
      el('td', {}, fmtInt(route.restarts)),
    ));
  }
}

/* ------------------------------------------------------------------ */
/* Manage services                                                     */
/* ------------------------------------------------------------------ */

function parseEnv(text) {
  const env = {};
  const lines = String(text === null || text === undefined ? '' : text).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    let raw = lines[i];
    if (raw.endsWith('\r')) raw = raw.slice(0, -1);
    if (raw.trim() === '') continue;
    const eq = raw.indexOf('=');
    if (eq === -1) throw new Error(`LINE ${i + 1}: EXPECTED KEY=VALUE`);
    const key = raw.slice(0, eq).trim();
    if (key === '') throw new Error(`LINE ${i + 1}: EMPTY KEY`);
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`LINE ${i + 1}: INVALID KEY "${key}" — USE [A-Za-z_][A-Za-z0-9_]*`);
    }
    env[key] = raw.slice(eq + 1);
  }
  return env;
}

function envToText(env) {
  if (!isObject(env)) return '';
  return Object.entries(env)
    .filter(([key]) => typeof key === 'string' && key !== '')
    .map(([key, value]) => `${key}=${value === null || value === undefined ? '' : String(value)}`)
    .join('\n');
}

function makeInput(name, { placeholder = '', value = '', required = false } = {}) {
  return el('input', {
    type: 'text',
    name,
    placeholder,
    value,
    class: 'input',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    required: required || undefined,
  });
}

function fieldWrap(id, labelText, control, helpText, wide = false) {
  const helpId = `help-${id}`;
  control.id = id;
  control.setAttribute('aria-describedby', helpId);
  return el('div', { class: `field${wide ? ' field-wide' : ''}` },
    el('label', { for: id }, labelText),
    control,
    el('p', { class: 'help', id: helpId }, helpText),
  );
}

function setFormBusy(st, busy, label) {
  for (const control of st.controls) control.disabled = busy;
  st.resetBtn.disabled = busy;
  st.submitBtn.disabled = busy;
  setButtonLabel(st.submitBtn, 'upload', busy ? label : SUBMIT_LABEL);
}

function resetDeployForm(st, { keepStatus = false } = {}) {
  st.routeInput.value = '';
  st.repoInput.value = '';
  st.tagInput.value = 'latest';
  st.assetInput.value = 'source';
  st.startInput.value = '';
  st.envInput.value = '';
  st.editing = null;
  st.modeEl.textContent = 'NEW SERVICE';
  if (!keepStatus) setStatus(st.statusEl, '', '');
}

function setupServices(seq) {
  const statusEl = el('div', { class: 'status-region', id: 'services-status', role: 'status', 'aria-live': 'polite' });

  const pageHead = el('div', { class: 'page-head' },
    el('div', {},
      el('h1', { class: 'page-title' }, icon('layers'), 'MANAGE SERVICES'),
      el('p', { class: 'page-sub' }, 'DEPLOY, REPLACE, OR DELETE GITHUB RELEASE SERVICES'),
    ),
  );

  const routeInput = makeInput('route', { placeholder: '/my-service', required: true });
  const repoInput = makeInput('repo', { placeholder: 'owner/repo', required: true });
  const tagInput = makeInput('tag', { value: 'latest', placeholder: 'latest', required: true });
  const assetInput = makeInput('asset', { value: 'source', placeholder: 'source', required: true });
  const startInput = makeInput('startCmd', { placeholder: './app', required: true });
  const envInput = el('textarea', {
    name: 'env',
    class: 'input textarea',
    rows: '4',
    placeholder: 'KEY=VALUE',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    wrap: 'off',
  });

  const submitBtn = iconButton({ type: 'submit', class: 'btn btn-primary', id: 'deploy-submit' }, 'upload', SUBMIT_LABEL);
  const resetBtn = iconButton({ type: 'button', class: 'btn btn-secondary btn-small', id: 'form-reset' }, 'refresh', 'RESET FORM');
  const modeEl = el('span', { class: 'form-mode', id: 'form-mode' }, 'NEW SERVICE');

  const form = el('form', { id: 'deploy-form', class: 'deploy-form', novalidate: true, autocomplete: 'off' },
    el('div', { class: 'form-grid' },
      fieldWrap('f-route', 'ROUTE', routeInput, 'URL PATH PREFIX FOR THIS SERVICE — E.G. /my-service'),
      fieldWrap('f-repo', 'GITHUB REPO', repoInput, 'RELEASE REPOSITORY AS owner/repo'),
      fieldWrap('f-tag', 'TAG', tagInput, 'RELEASE TAG TO DOWNLOAD'),
      fieldWrap('f-asset', 'ASSET', assetInput, 'ASSET NAME SUBSTRING (E.G. linux-amd64) — OR source FOR THE SOURCE ARCHIVE'),
      fieldWrap('f-start', 'START COMMAND', startInput, 'RUNS IN THE EXTRACTED DIRECTORY; BIND TO 127.0.0.1:$PORT', true),
      fieldWrap('f-env', 'ENV', envInput, 'ONE KEY=VALUE PER LINE — VALUES ARE STORED IN PRIVATE STATE; PORT, HOST, HOSTNAME, BIND_HOST ARE RESERVED', true),
    ),
    el('div', { class: 'form-actions' }, submitBtn, modeEl),
  );

  const formPanel = el('section', { class: 'panel', id: 'deploy-panel', 'aria-labelledby': 'deploy-title' },
    el('div', { class: 'panel-head' },
      el('h2', { id: 'deploy-title' }, icon('terminal'), 'DEPLOY / REPLACE SERVICE'),
      resetBtn,
    ),
    form,
  );

  const tbody = el('tbody');
  const table = el('table', { class: 'data-table table-services', 'aria-labelledby': 'services-table-title' },
    el('thead', {},
      el('tr', {},
        ['ROUTE', 'REPO:TAG', 'STATUS', 'PORT / PID', 'RESTARTS', 'UPDATED', 'ACTIONS'].map((heading) =>
          el('th', { scope: 'col' }, heading)),
      ),
    ),
    tbody,
  );
  const listPanel = el('section', { class: 'panel', 'aria-labelledby': 'services-table-title' },
    el('div', { class: 'panel-head' },
      el('h2', { id: 'services-table-title' }, icon('server'), 'SERVICES'),
    ),
    el('div', { class: 'table-wrap' }, table),
  );

  const st = {
    seq,
    statusEl,
    formPanel,
    resetBtn,
    submitBtn,
    routeInput,
    repoInput,
    tagInput,
    assetInput,
    startInput,
    envInput,
    controls: [routeInput, repoInput, tagInput, assetInput, startInput, envInput],
    modeEl,
    tbody,
    routes: [],
    loaded: false,
    loadError: null,
    editing: null,
    busy: false,
    deleting: null,
    armed: null,
    armedBtn: null,
    armedTimer: null,
    actionButtons: [],
  };
  services = st;

  shell.view.replaceChildren(pageHead, statusEl, formPanel, listPanel);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submitDeploy(st);
  });

  resetBtn.addEventListener('click', () => {
    if (st.busy || st.deleting !== null) return;
    disarmDelete(st);
    resetDeployForm(st);
    setStatus(st.statusEl, 'FORM RESET', 'info');
    st.routeInput.focus();
  });

  renderServicesTable(st);
  loadServicesRoutes(st);
}

function isStaleServices(st, seq) {
  return services !== st || st.seq !== seq || seq !== renderSeq;
}

async function loadServicesRoutes(st) {
  if (services !== st) return false;
  const seq = renderSeq;
  let ok = false;
  let data;
  try {
    data = await api('/_admin/routes');
  } catch (err) {
    if (isStaleServices(st, seq)) return false;
    if (err instanceof AuthError) {
      sessionExpired();
      return false;
    }
    st.loadError = err && err.message ? err.message : 'UNKNOWN ERROR';
    renderServicesTable(st);
    setStatus(st.statusEl, `LOAD FAILED: ${st.loadError}`, 'error');
    return false;
  }
  if (isStaleServices(st, seq)) return false;
  st.routes = Array.isArray(data.routes) ? data.routes.filter(isObject) : [];
  st.loaded = true;
  st.loadError = null;
  renderServicesTable(st);
  ok = true;
  return ok;
}

function armDelete(st, route, btn) {
  disarmDelete(st);
  st.armed = route;
  st.armedBtn = btn;
  setButtonLabel(btn, 'alert-triangle', 'CONFIRM DELETE?');
  btn.classList.remove('btn-danger');
  btn.classList.add('btn-confirm');
  btn.setAttribute('aria-label', `Confirm delete ${route}`);
  st.armedTimer = window.setTimeout(() => {
    if (services === st && st.armedBtn === btn) disarmDelete(st);
  }, CONFIRM_MS);
}

function disarmDelete(st) {
  if (!st) return;
  if (st.armedTimer !== null) {
    clearTimeout(st.armedTimer);
    st.armedTimer = null;
  }
  if (st.armedBtn) {
    const route = st.armed === null || st.armed === undefined ? '' : st.armed;
    setButtonLabel(st.armedBtn, 'trash', 'DELETE');
    st.armedBtn.classList.remove('btn-confirm');
    st.armedBtn.classList.add('btn-danger');
    st.armedBtn.setAttribute('aria-label', `Delete ${route}`);
  }
  st.armed = null;
  st.armedBtn = null;
}

function renderServicesTable(st) {
  disarmDelete(st);
  st.actionButtons = [];
  st.tbody.replaceChildren();

  if (!st.loaded) {
    const message = st.loadError ? `LOAD FAILED: ${st.loadError}` : 'LOADING SERVICES…';
    st.tbody.append(el('tr', { class: 'empty-row' }, el('td', { colspan: '7' }, message)));
    return;
  }

  if (st.routes.length === 0) {
    st.tbody.append(el('tr', { class: 'empty-row' },
      el('td', { colspan: '7' },
        el('div', { class: 'empty-state' },
          icon('server', 'icon-xl'),
          el('p', { class: 'empty-text' }, 'NO SERVICES FOUND.'),
        ),
      ),
    ));
    return;
  }

  for (const entry of st.routes) {
    const route = typeof entry.route === 'string' ? entry.route : '';

    const editBtn = iconButton({
      type: 'button',
      class: 'btn btn-secondary btn-small',
      'data-action': 'edit',
      'aria-label': `Edit ${route}`,
      disabled: st.busy ? true : undefined,
    }, 'edit', 'EDIT');
    const delBtn = iconButton({
      type: 'button',
      class: 'btn btn-danger btn-small',
      'data-action': 'delete',
      'aria-label': `Delete ${route}`,
      disabled: st.busy ? true : undefined,
    }, 'trash', 'DELETE');
    st.actionButtons.push(editBtn, delBtn);

    editBtn.addEventListener('click', () => {
      if (st.busy || st.deleting !== null) return;
      disarmDelete(st);
      startEdit(st, route);
    });
    delBtn.addEventListener('click', () => {
      if (st.busy || st.deleting !== null) return;
      if (st.armed === route && st.armedBtn === delBtn) {
        disarmDelete(st);
        deleteService(st, route, delBtn, editBtn);
      } else {
        armDelete(st, route, delBtn);
      }
    });

    const repoCell = el('td', {}, `${fmtText(entry.repo)}:${fmtText(entry.tag)}`);
    if (typeof entry.error === 'string' && entry.error) {
      repoCell.append(el('div', { class: 'cell-sub cell-error' }, entry.error));
    }

    st.tbody.append(el('tr', {},
      el('td', { class: 'cell-route' }, route || DASH),
      repoCell,
      el('td', {}, statusBadge(entry.status)),
      el('td', {}, `${fmtText(entry.port)} / ${fmtText(entry.pid)}`),
      el('td', {}, fmtInt(entry.restarts)),
      el('td', {}, fmtTime(entry.updatedAt)),
      el('td', { class: 'cell-actions' },
        el('div', { class: 'action-group' }, editBtn, delBtn),
      ),
    ));
  }
}

function startEdit(st, route) {
  const entry = st.routes.find((item) => isObject(item) && item.route === route);
  if (!entry) return;
  st.editing = route;
  st.routeInput.value = typeof entry.route === 'string' ? entry.route : '';
  st.repoInput.value = entry.repo === null || entry.repo === undefined ? '' : String(entry.repo);
  st.tagInput.value = entry.tag === null || entry.tag === undefined ? '' : String(entry.tag);
  st.assetInput.value = entry.asset === null || entry.asset === undefined ? '' : String(entry.asset);
  st.startInput.value = entry.startCmd === null || entry.startCmd === undefined ? '' : String(entry.startCmd);
  st.envInput.value = envToText(entry.env);
  st.modeEl.textContent = `EDITING ${route} — SUBMIT TO REPLACE`;
  setStatus(st.statusEl, `EDITING ${route} — CHANGE FIELDS AND SUBMIT TO REPLACE`, 'info');

  const reduce = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  st.formPanel.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
  st.routeInput.focus({ preventScroll: true });
  try {
    st.routeInput.setSelectionRange(st.routeInput.value.length, st.routeInput.value.length);
  } catch {
    /* noop */
  }
}

async function submitDeploy(st) {
  if (st.busy) return;
  if (st.deleting !== null) {
    setStatus(st.statusEl, `DELETE IN PROGRESS: ${st.deleting} — WAIT FOR IT TO FINISH`, 'info');
    return;
  }
  disarmDelete(st);

  const route = st.routeInput.value.trim();
  const repo = st.repoInput.value.trim();
  const tag = st.tagInput.value.trim();
  const asset = st.assetInput.value.trim();
  const startCmd = st.startInput.value.trim();

  if (!route) {
    setStatus(st.statusEl, 'ROUTE IS REQUIRED — E.G. /my-service', 'error');
    st.routeInput.focus();
    return;
  }
  if (!route.startsWith('/')) {
    setStatus(st.statusEl, 'ROUTE MUST START WITH / — E.G. /my-service', 'error');
    st.routeInput.focus();
    return;
  }
  if (/\s/.test(route)) {
    setStatus(st.statusEl, 'ROUTE MUST NOT CONTAIN WHITESPACE', 'error');
    st.routeInput.focus();
    return;
  }
  if (!repo) {
    setStatus(st.statusEl, 'GITHUB REPO IS REQUIRED — E.G. owner/repo', 'error');
    st.repoInput.focus();
    return;
  }
  if (!tag) {
    setStatus(st.statusEl, 'TAG IS REQUIRED — E.G. latest', 'error');
    st.tagInput.focus();
    return;
  }
  if (!asset) {
    setStatus(st.statusEl, 'ASSET IS REQUIRED — E.G. linux-amd64 OR source', 'error');
    st.assetInput.focus();
    return;
  }
  if (!startCmd) {
    setStatus(st.statusEl, 'START COMMAND IS REQUIRED — E.G. ./app', 'error');
    st.startInput.focus();
    return;
  }

  let env;
  try {
    env = parseEnv(st.envInput.value);
  } catch (err) {
    setStatus(st.statusEl, `INVALID ENV — ${err.message}`, 'error');
    st.envInput.focus();
    return;
  }

  const payload = { route, repo, tag, asset, startCmd, env };
  const seq = renderSeq;
  st.busy = true;
  setFormBusy(st, true, 'DEPLOYING…');
  disarmDelete(st);
  for (const btn of st.actionButtons) btn.disabled = true;
  setStatus(st.statusEl, `QUEUED: deploying ${route} — downloading release and waiting for health check…`, 'info');

  let data;
  try {
    data = await api('/_admin/deploy', { method: 'POST', body: payload });
  } catch (err) {
    if (isStaleServices(st, seq)) return;
    if (err instanceof AuthError) {
      sessionExpired();
      return;
    }
    st.busy = false;
    setFormBusy(st, false, SUBMIT_LABEL);
    renderServicesTable(st);
    setStatus(st.statusEl, `DEPLOY FAILED: ${err && err.message ? err.message : 'UNKNOWN ERROR'}`, 'error');
    return;
  }

  if (isStaleServices(st, seq)) return;
  st.busy = false;
  setFormBusy(st, false, SUBMIT_LABEL);
  const result = isObject(data.route) ? data.route : {};
  const outRoute = typeof result.route === 'string' && result.route ? result.route : route;
  const outStatus = typeof result.status === 'string' && result.status ? result.status : 'deployed';
  const outPort = result.port === null || result.port === undefined || result.port === '' ? '?' : String(result.port);
  resetDeployForm(st, { keepStatus: true });
  renderServicesTable(st);
  setStatus(st.statusEl, `DEPLOYED: ${outRoute} is ${outStatus} on 127.0.0.1:${outPort}`, 'ok');
  await loadServicesRoutes(st);
}

async function deleteService(st, route, delBtn, editBtn) {
  if (st.deleting !== null || st.busy) return;
  const seq = renderSeq;
  st.deleting = route;
  delBtn.disabled = true;
  setButtonLabel(delBtn, 'trash', 'DELETING…');
  if (editBtn) editBtn.disabled = true;
  for (const btn of st.actionButtons) btn.disabled = true;
  setStatus(st.statusEl, `DELETING ${route}…`, 'info');

  let deletedRoute = route;
  try {
    const slug = route.replace(/^\/+/, '');
    const data = await api(`/_admin/routes/${encodeURIComponent(slug)}`, { method: 'DELETE' });
    if (isStaleServices(st, seq)) return;
    if (isObject(data) && typeof data.route === 'string' && data.route) deletedRoute = data.route;
  } catch (err) {
    if (isStaleServices(st, seq)) return;
    if (err instanceof AuthError) {
      sessionExpired();
      return;
    }
    st.deleting = null;
    renderServicesTable(st);
    setStatus(st.statusEl, `DELETE FAILED: ${err && err.message ? err.message : 'UNKNOWN ERROR'}`, 'error');
    return;
  }

  st.deleting = null;
  if (st.editing === route || st.editing === deletedRoute) {
    resetDeployForm(st, { keepStatus: true });
  }
  st.routes = st.routes.filter((item) => !isObject(item) || (item.route !== route && item.route !== deletedRoute));
  renderServicesTable(st);
  setStatus(st.statusEl, `DELETED: ${deletedRoute}`, 'ok');
  await loadServicesRoutes(st);
}

/* ------------------------------------------------------------------ */
/* Start                                                               */
/* ------------------------------------------------------------------ */

window.addEventListener('hashchange', () => {
  if (shell) renderRoute();
});

boot();
