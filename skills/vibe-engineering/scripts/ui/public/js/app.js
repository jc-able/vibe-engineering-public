/**
 * Vibe Engineering dashboard: app shell, router, live store and shared UI.
 * Plain ES modules, no build step, no network calls except to this server.
 *
 * ---------------------------------------------------------------------------
 * API for view modules (import from '../app.js')
 * ---------------------------------------------------------------------------
 * View modules live in ./views/ and export:
 *   export function mount(root, ctx) { ...; return cleanupFn }   // cleanup is optional
 *   ctx = { route, params, rest, prev, store, signal, onCleanup(fn) }
 *     route   'files' | 'me' | 'history' | ... (me.js gets every Me sub-page: me, history,
 *             queue, filament, device, alerts, settings, phone, about)
 *     params  query of the hash as a plain object (#/files?tab=model -> {tab:'model'})
 *     rest    extra path parts (#/history/abc -> ['abc'])
 *     prev    the previous route name or null (show a back arrow when it was 'devices')
 *     signal  AbortSignal, aborted when the view unmounts (pass it to getJSON)
 *
 * DOM
 *   h(tag, props, ...children)  create an element. props: class (string|array), style (string|object,
 *                               '--vars' allowed), dataset, on<Event> handlers (onClick), ref(el),
 *                               html (TRUSTED markup only, e.g. icon strings), value/checked/...
 *                               as properties, anything else as attributes. Text children are
 *                               always inserted as text (escaped). null/false children are skipped.
 *   esc(text)                   HTML-escape for the rare place you build markup strings.
 *   icon(name, {size, cls})     original SVG icon element (see icons.js ICON_NAMES)
 *   clear(el, ...children)      replace an element's children
 *
 * Data
 *   store.state                 latest view model (or null before the first load)
 *   store.subscribe(fn, {immediate=true}) -> unsubscribe     fn(state, prev) on every change
 *   store.on(event, fn) -> unsubscribe   events: 'toast' {level,text}, 'action' {id,action,status,
 *                               message}, 'recorder' {...}, 'settings' (settings response),
 *                               'connection' {live:boolean}, 'signedout' (any API call answered 401:
 *                               the shell then swaps every page for the signed-out screen)
 *   store.settings              last GET /api/settings response or null
 *   store.loadSettings(force)   -> Promise<settings response>
 *   store.saveSettings(patch)   -> Promise<settings>  (POST /api/settings, then reloads)
 *   getJSON(url, {signal})      -> Promise<json>; throws Error(plain message)
 *   postJSON(url, body)         -> Promise<json>; adds X-Vibe-UI: 1; throws Error(plain message) on
 *                               HTTP errors and when the reply says {ok:false}
 *
 * Navigation
 *   router.navigate('#/files?tab=model', {replace})
 *   router.back(fallback = '#/devices')   in-app back, or the fallback when there's no history
 *   router.updateParams({tab:'model'})    rewrite the current hash query without remounting
 *   router.current()                      -> {route, params, rest}
 *   window.vibe.openPrintDialog({fileId}|{queueId})   F2 sets this; Devices calls it when present
 *
 * UI
 *   openSheet({title, content, footer, onClose, className, dismissible}) -> {el, body, close, setContent}
 *        content/footer: Node | string | (sheet) => Node. Bottom sheet on phones, dialog on desktop.
 *   closeSheet()                          close the top sheet
 *   closeAllSheets({force})               close every sheet (the router does this on each page change;
 *                                         sheets opened with dismissible:false stay unless force)
 *   confirmSheet({title, body, confirmText, cancelText, danger}) -> Promise<boolean>
 *   actionSheet({title, actions:[{label, icon, danger, onSelect}]})
 *   toast(text, level = 'info' | 'ok' | 'warn' | 'error', {timeout})
 *   pageHeader({title, back, center, actions, sub})   back: true or a fallback hash
 *   sectionHead(title, moreHref, moreText = 'More')
 *   toggleSwitch({checked, onChange(next), label, disabled}) -> button with .setChecked(v), .setBusy(v)
 *   listRow({icon, title, sub, href, onClick, badge, right, chevron = true})
 *   emptyState({icon, title, text, action})       chip(text, tone)     progressBar(pct)
 *   thumbImg(url, {alt, icon, cls})               spinner()            skeleton({lines, height})
 *   printerStatus(state) -> {label, tone}         tone: 'accent' | 'warn' | 'danger' | 'muted' | 'info'
 *
 * Format (fmt.*)
 *   minutes(176) '2h 56min'   timeLeft(176) 'About 2h 56min left'   duration(9) '9s'
 *   hours(16560) '4.6h'       bytes(4300000) '4.1 MB'               grams(117) '117g'
 *   temp(219.6) '220'         date(iso)  time(iso)  dateTime(iso)  dayLabel(iso)  ago(iso)
 *
 * Theme
 *   getTheme() -> 'system' | 'dark' | 'light';  setTheme(mode)   (localStorage 'vibe-theme')
 */
import { icon, iconSvg, logoMark } from './icons.js';

export { icon, iconSvg, logoMark };

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'defs', 'linearGradient', 'radialGradient', 'stop', 'text', 'clipPath', 'mask', 'use']);
const PROPS = new Set(['value', 'checked', 'selected', 'muted', 'indeterminate', 'textContent', 'scrollTop']);

export function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function appendChildren(el, children) {
  for (const child of children) {
    if (child == null || child === false || child === true) continue;
    if (Array.isArray(child)) appendChildren(el, child);
    else if (child instanceof Node) el.append(child);
    else el.append(document.createTextNode(String(child)));
  }
}

export function h(tag, props, ...children) {
  const isSvg = SVG_TAGS.has(tag);
  const el = isSvg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class' || key === 'className') {
        const cls = Array.isArray(value) ? value.filter(Boolean).join(' ') : value;
        if (cls) el.setAttribute('class', cls);
      } else if (key === 'style' && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          if (v == null) continue;
          if (k.startsWith('--')) el.style.setProperty(k, v);
          else el.style[k] = v;
        }
      } else if (key === 'dataset') {
        for (const [k, v] of Object.entries(value)) if (v != null) el.dataset[k] = v;
      } else if (key === 'html') {
        el.innerHTML = value;
      } else if (key === 'ref' && typeof value === 'function') {
        value(el);
      } else if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (PROPS.has(key) && !isSvg) {
        el[key] = value;
      } else if (value === true) {
        el.setAttribute(key, '');
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  appendChildren(el, children);
  return el;
}

export function clear(el, ...children) {
  el.replaceChildren();
  appendChildren(el, children);
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

function plainError(res, body) {
  if (body && typeof body === 'object' && (body.error || body.message)) return body.error || body.message;
  if (res.status === 401) return 'This browser isn’t signed in to the dashboard. Open the link from “vibe.mjs ui --lan” again.';
  if (res.status === 403) return 'The dashboard refused this request.';
  if (res.status === 404) return 'That item wasn’t found.';
  if (res.status === 503) return 'That part of the dashboard isn’t available right now.';
  return `The dashboard answered with an error (${res.status}).`;
}

async function readBody(res) {
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return { error: res.ok ? null : text.slice(0, 200) }; }
}

export async function getJSON(url, { signal } = {}) {
  let res;
  try {
    res = await fetch(url, { signal, headers: { Accept: 'application/json' }, cache: 'no-store' });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new Error('Can’t reach the dashboard server. Is it still running?');
  }
  const body = await readBody(res);
  if (res.status === 401) store.markSignedOut();
  if (!res.ok) throw Object.assign(new Error(plainError(res, body)), { status: res.status, body });
  return body;
}

export async function postJSON(url, data = {}, { signal } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Vibe-UI': '1' },
      body: JSON.stringify(data ?? {}),
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new Error('Can’t reach the dashboard server. Is it still running?');
  }
  const body = await readBody(res);
  if (res.status === 401) store.markSignedOut();
  if (!res.ok || (body && body.ok === false)) throw Object.assign(new Error(plainError(res, body)), { status: res.status, body });
  return body ?? { ok: true };
}

export const api = { getJSON, postJSON };

// ---------------------------------------------------------------------------
// Store: GET /api/state, then the SSE stream with reconnect
// ---------------------------------------------------------------------------

function createStore() {
  let state = null;
  let settings = null;
  let settingsPromise = null;
  let es = null;
  let retryTimer = null;
  let attempt = 0;
  let live = false;
  let bannerTimer = null;
  let signedOut = false;
  const subs = new Set();
  const listeners = new Map();

  function emit(event, data) {
    for (const fn of listeners.get(event) || []) {
      try { fn(data); } catch (err) { console.error(err); }
    }
  }

  function setState(next) {
    if (!next || typeof next !== 'object') return;
    const prev = state;
    state = next;
    for (const fn of [...subs]) {
      try { fn(state, prev); } catch (err) { console.error(err); }
    }
  }

  function setLive(value) {
    if (live === value) return;
    live = value;
    emit('connection', { live });
    clearTimeout(bannerTimer);
    if (live) showBanner(false);
    else bannerTimer = setTimeout(() => { if (!live) showBanner(true); }, 1500);
  }

  async function fetchState() {
    const next = await getJSON('/api/state');
    setState(next);
    return next;
  }

  /** The sign-in key was changed (or the cookie expired): stop the stream and every retry for good. */
  function markSignedOut() {
    if (signedOut) return;
    signedOut = true;
    clearTimeout(retryTimer);
    clearTimeout(hiddenTimer);
    clearTimeout(bannerTimer);
    if (es) { es.close(); es = null; }
    emit('signedout', {});
  }

  // Fetch the state first: a 401 there means this browser was signed out, so don't reopen the stream.
  async function reconnect() {
    if (signedOut) return;
    try { await fetchState(); } catch { /* getJSON marks a 401; anything else is retried by the stream */ }
    if (!signedOut) connect();
  }

  // A hidden tab gives its stream back after a minute: browsers allow only about six
  // connections per server, and the camera and other tabs need them. It reconnects on return.
  // With this browser's system notifications on, the stream stays open: alerts only arrive through it.
  let hiddenTimer = null;
  let pausedWhileHidden = false;
  let watchingVisibility = false;
  function watchVisibility() {
    if (watchingVisibility) return;
    watchingVisibility = true;
    const pause = () => {
      if (!es) return;
      pausedWhileHidden = true;
      clearTimeout(retryTimer);
      es.close();
      es = null;
    };
    const resume = () => {
      if (!pausedWhileHidden) return;
      pausedWhileHidden = false;
      reconnect();
    };
    document.addEventListener('visibilitychange', () => {
      clearTimeout(hiddenTimer);
      if (document.hidden) hiddenTimer = setTimeout(() => { if (document.hidden && !browserNotifyOn()) pause(); }, 60000);
      else resume();
    });
    // Leaving the page (or entering the back/forward cache) must free the connection too.
    window.addEventListener('pagehide', pause);
    window.addEventListener('pageshow', (e) => { if (e.persisted) resume(); });
  }

  function connect() {
    if (signedOut) return;
    watchVisibility();
    clearTimeout(retryTimer);
    if (es) { es.close(); es = null; }
    if (typeof EventSource === 'undefined') return;
    es = new EventSource('/api/events');
    es.onopen = () => { attempt = 0; setLive(true); };
    es.addEventListener('state', (e) => { setLive(true); try { setState(JSON.parse(e.data)); } catch { /* ignore a bad frame */ } });
    for (const name of ['toast', 'action', 'recorder', 'notify']) {
      es.addEventListener(name, (e) => { try { emit(name, JSON.parse(e.data)); } catch { /* ignore */ } });
    }
    es.onerror = () => {
      if (signedOut) return;
      setLive(false);
      // The browser retries by itself unless the server refused the stream (then it gives up).
      if (es && es.readyState === EventSource.CLOSED) {
        es.close();
        es = null;
        // EventSource hides the HTTP status, so ask /api/state whether this browser was signed out.
        getJSON('/api/state').then(setState, () => {}).then(() => {
          if (signedOut) return;
          const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt++, 5));
          clearTimeout(retryTimer);
          retryTimer = setTimeout(reconnect, delay);
        });
      }
    };
  }

  async function loadSettings(force = false) {
    if (settings && !force) return settings;
    if (!settingsPromise || force) {
      settingsPromise = getJSON('/api/settings')
        .then((s) => { settings = s; emit('settings', s); return s; })
        .finally(() => { settingsPromise = null; });
    }
    return settingsPromise;
  }

  async function saveSettings(patch) {
    const res = await postJSON('/api/settings', patch);
    if (settings && res?.settings) {
      settings = { ...settings, settings: res.settings };
      emit('settings', settings);
    }
    loadSettings(true).catch(() => {});
    return res?.settings;
  }

  return {
    get state() { return state; },
    get settings() { return settings; },
    get live() { return live; },
    get signedOut() { return signedOut; },
    fetchState,
    connect,
    markSignedOut,
    loadSettings,
    saveSettings,
    subscribe(fn, { immediate = true } = {}) {
      subs.add(fn);
      if (immediate && state) {
        try { fn(state, null); } catch (err) { console.error(err); }
      }
      return () => subs.delete(fn);
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit,
  };
}

export const store = createStore();

// ---------------------------------------------------------------------------
// Format helpers
// ---------------------------------------------------------------------------

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

function toDate(iso) {
  if (!iso) return null;
  const d = iso instanceof Date ? iso : new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const fmt = {
  minutes(min) {
    if (!isNum(min)) return '';
    const total = Math.max(0, Math.round(min));
    const hrs = Math.floor(total / 60);
    const m = total % 60;
    if (hrs && m) return `${hrs}h ${m}min`;
    if (hrs) return `${hrs}h`;
    return `${m}min`;
  },
  timeLeft(min) {
    if (!isNum(min) || min < 0) return '';
    if (min < 1) return 'Less than a minute left';
    return `About ${fmt.minutes(min)} left`;
  },
  duration(sec) {
    if (!isNum(sec) || sec < 0) return '';
    const s = Math.round(sec);
    if (s < 60) return `${s}s`;
    const hrs = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (hrs) return `${hrs}h ${String(m).padStart(2, '0')}m`;
    return `${m}m ${String(r).padStart(2, '0')}s`;
  },
  hours(sec) {
    if (!isNum(sec) || sec < 0) return '';
    if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))}min`;
    return `${(sec / 3600).toFixed(1).replace(/\.0$/, '')}h`;
  },
  bytes(n) {
    if (!isNum(n) || n < 0) return '';
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
  },
  grams(g) {
    if (!isNum(g)) return '';
    return g < 10 ? `${g.toFixed(1).replace(/\.0$/, '')}g` : `${Math.round(g)}g`;
  },
  temp(n) {
    return isNum(n) ? String(Math.round(n)) : '--';
  },
  percent(n) {
    return isNum(n) ? `${Math.round(n)}%` : '';
  },
  date(iso) {
    const d = toDate(iso);
    if (!d) return '';
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  },
  time(iso) {
    const d = toDate(iso);
    return d ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  },
  dateTime(iso) {
    const d = toDate(iso);
    return d ? `${fmt.date(d)}, ${fmt.time(d)}` : '';
  },
  dayLabel(iso) {
    const d = toDate(iso);
    if (!d) return '';
    const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((start(new Date()) - start(d)) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    if (diff > 1 && diff < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
    return fmt.date(d);
  },
  ago(iso) {
    const d = toDate(iso);
    if (!d) return '';
    const s = Math.round((Date.now() - d.getTime()) / 1000);
    if (s < 45) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return fmt.date(d);
  },
};

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

const THEME_KEY = 'vibe-theme';

export function getTheme() {
  try { return localStorage.getItem(THEME_KEY) || 'system'; } catch { return 'system'; }
}

function applyTheme(mode) {
  const root = document.documentElement;
  if (mode === 'dark' || mode === 'light') root.dataset.theme = mode;
  else delete root.dataset.theme;
  // Keep the browser chrome colour in step with the page background.
  requestAnimationFrame(() => {
    const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
    if (!bg) return;
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      if (mode === 'system') meta.setAttribute('content', meta.dataset.default || meta.getAttribute('content'));
      else { if (!meta.dataset.default) meta.dataset.default = meta.getAttribute('content'); meta.setAttribute('content', bg); }
    }
  });
}

export function setTheme(mode) {
  const value = ['dark', 'light'].includes(mode) ? mode : 'system';
  try {
    if (value === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, value);
  } catch { /* private mode: still apply for this visit */ }
  applyTheme(value);
}

applyTheme(getTheme());

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

const TOAST_ICONS = { ok: 'check', error: 'warning', warn: 'warning', info: 'info' };

export function toast(text, level = 'info', { timeout } = {}) {
  const root = document.getElementById('toasts');
  if (!root || !text) return;
  const lvl = TOAST_ICONS[level] ? level : 'info';
  const el = h('div', { class: ['toast', `toast-${lvl}`], role: lvl === 'error' ? 'alert' : 'status' },
    icon(TOAST_ICONS[lvl], { size: 18 }),
    h('span', { class: 'toast-text' }, text));
  const remove = () => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), reducedMotion() ? 0 : 220);
  };
  el.addEventListener('click', remove);
  root.append(el);
  while (root.children.length > 3) root.firstElementChild.remove();
  setTimeout(remove, timeout ?? (lvl === 'error' ? 6000 : 3500));
}

// ---------------------------------------------------------------------------
// Sheets (bottom sheet on phones, centred dialog on wide screens)
// ---------------------------------------------------------------------------

const sheetStack = [];

function resolveContent(content, sheet) {
  if (typeof content === 'function') return content(sheet);
  if (typeof content === 'string') return h('p', { class: 'sheet-text' }, content);
  return content;
}

export function openSheet({ title, content, footer, onClose, className, dismissible = true, label } = {}) {
  const root = document.getElementById('sheets') || document.body;
  const prevFocus = document.activeElement;
  let closed = false;
  const body = h('div', { class: 'sheet-body' });
  const foot = h('div', { class: 'sheet-foot' });
  const closeBtn = h('button', { class: 'icon-btn sheet-close', type: 'button', 'aria-label': 'Close', onClick: () => sheet.close() }, icon('close', { size: 20 }));
  const head = h('div', { class: 'sheet-head' },
    h('div', { class: 'sheet-grabber', 'aria-hidden': 'true' }),
    title ? h('h2', { class: 'sheet-title' }, title) : null,
    dismissible ? closeBtn : null);
  const panel = h('div', { class: ['sheet', className], role: 'dialog', 'aria-modal': 'true', 'aria-label': title || label || 'Details', tabindex: '-1' }, head, body, foot);
  const backdrop = h('div', { class: 'sheet-backdrop', onClick: () => { if (dismissible) sheet.close(); } });
  const layer = h('div', { class: 'sheet-layer' }, backdrop, panel);

  const sheet = {
    el: panel,
    body,
    close(result) {
      if (closed) return;
      closed = true;
      const i = sheetStack.indexOf(sheet);
      if (i >= 0) sheetStack.splice(i, 1);
      layer.classList.remove('open');
      layer.classList.add('closing');
      setTimeout(() => layer.remove(), reducedMotion() ? 0 : 240);
      if (!sheetStack.length) document.documentElement.classList.remove('sheet-open');
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
        try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
      try { onClose?.(result); } catch (err) { console.error(err); }
    },
    setContent(next) { clear(body, resolveContent(next, sheet)); },
    setFooter(next) {
      clear(foot, resolveContent(next, sheet));
      foot.hidden = !foot.childNodes.length;
      // The body then ends the sheet and needs the home-indicator padding (the hidden foot still counts for :last-child).
      panel.classList.toggle('no-foot', foot.hidden);
    },
    get closed() { return closed; },
  };
  sheet.setContent(content);
  sheet.setFooter(footer ?? null);

  // Swipe down on the header to dismiss (phones).
  if (dismissible) {
    let startY = null;
    let dy = 0;
    head.addEventListener('touchstart', (e) => { startY = e.touches[0].clientY; dy = 0; panel.style.transition = 'none'; }, { passive: true });
    head.addEventListener('touchmove', (e) => {
      if (startY == null) return;
      dy = Math.max(0, e.touches[0].clientY - startY);
      panel.style.transform = `translateY(${dy}px)`;
    }, { passive: true });
    head.addEventListener('touchend', () => {
      panel.style.transition = '';
      panel.style.transform = '';
      if (dy > 90) sheet.close();
      startY = null;
    });
  }

  root.append(layer);
  sheetStack.push(sheet);
  document.documentElement.classList.add('sheet-open');
  requestAnimationFrame(() => requestAnimationFrame(() => layer.classList.add('open')));
  setTimeout(() => {
    const first = panel.querySelector('[autofocus]') || panel;
    try { first.focus({ preventScroll: true }); } catch { /* ignore */ }
  }, 30);
  sheet.dismissible = dismissible;
  return sheet;
}

export function closeSheet(result) {
  sheetStack[sheetStack.length - 1]?.close(result);
}

/** Close every open sheet, top first. Sheets that can't be dismissed (an upload in progress) stay unless force. */
export function closeAllSheets({ force = false } = {}) {
  for (const sheet of [...sheetStack].reverse()) {
    if (force || sheet.dismissible) sheet.close();
  }
}

document.addEventListener('keydown', (e) => {
  const top = sheetStack[sheetStack.length - 1];
  if (!top) return;
  if (e.key === 'Escape' && top.dismissible) { e.preventDefault(); top.close(); return; }
  if (e.key === 'Tab') {
    // Keep keyboard focus inside the open sheet.
    const items = $$('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', top.el)
      .filter((x) => x.offsetParent !== null);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === top.el)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});

export function confirmSheet({ title = 'Are you sure?', body = '', confirmText = 'Confirm', cancelText = 'Cancel', danger = false, safeFocus = danger } = {}) {
  return new Promise((resolve) => {
    let result = false;
    const sheet = openSheet({
      title,
      className: 'sheet-confirm',
      content: typeof body === 'string' ? h('p', { class: 'sheet-text' }, body) : body,
      // A destructive confirm starts on Cancel, so a repeated Enter or Space can't stop a print by accident.
      footer: h('div', { class: 'btn-row' },
        h('button', { class: 'btn', type: 'button', autofocus: safeFocus, onClick: () => sheet.close() }, cancelText),
        h('button', { class: ['btn', danger ? 'btn-danger' : 'btn-primary'], type: 'button', autofocus: !safeFocus, onClick: () => { result = true; sheet.close(); } }, confirmText)),
      onClose: () => resolve(result),
    });
  });
}

export function actionSheet({ title, actions = [] } = {}) {
  const sheet = openSheet({
    title,
    className: 'sheet-actions',
    content: h('div', { class: 'action-list' }, actions.map((a) => h('button', {
      class: ['action-item', a.danger && 'danger'],
      type: 'button',
      disabled: a.disabled,
      onClick: () => { sheet.close(); a.onSelect?.(); },
    }, a.icon ? icon(a.icon, { size: 20 }) : null, h('span', null, a.label)))),
  });
  return sheet;
}

// ---------------------------------------------------------------------------
// Small shared UI pieces
// ---------------------------------------------------------------------------

export function spinner(size = 18) {
  return h('span', { class: 'spinner', style: { '--size': `${size}px` }, role: 'progressbar', 'aria-label': 'Loading' });
}

export function skeleton({ lines = 3, height } = {}) {
  if (height) return h('div', { class: 'skel', style: { height: typeof height === 'number' ? `${height}px` : height } });
  return h('div', { class: 'skel-lines' }, Array.from({ length: lines }, (_, i) => h('div', { class: 'skel skel-line', style: { width: `${[92, 70, 84, 60][i % 4]}%` } })));
}

export function chip(text, tone = 'muted') {
  return h('span', { class: ['chip', `chip-${tone}`] }, text);
}

export function progressBar(pct, { tone } = {}) {
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  return h('div', { class: ['progress', tone && `progress-${tone}`], role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(v)) },
    h('i', { style: { width: `${v}%` } }));
}

export function thumbImg(url, { alt = '', icon: ph = 'cube', cls = '' } = {}) {
  const box = h('div', { class: ['thumb', cls] });
  const placeholder = () => clear(box, h('span', { class: 'thumb-ph' }, icon(ph, { size: 30, stroke: 1.5 })));
  if (!url) placeholder();
  else {
    const img = h('img', { src: url, alt, loading: 'lazy', decoding: 'async', draggable: 'false' });
    img.addEventListener('error', placeholder, { once: true });
    box.append(img);
  }
  return box;
}

export function emptyState({ icon: ic = 'info', title, text, action } = {}) {
  return h('div', { class: 'empty-state' },
    h('div', { class: 'empty-icon' }, icon(ic, { size: 30, stroke: 1.6 })),
    title ? h('div', { class: 'empty-title' }, title) : null,
    text ? h('p', { class: 'empty-text' }, text) : null,
    action || null);
}

export function toggleSwitch({ checked = false, onChange, label = '', disabled = false } = {}) {
  const btn = h('button', {
    class: 'toggle',
    type: 'button',
    role: 'switch',
    'aria-checked': checked ? 'true' : 'false',
    'aria-label': label,
    disabled,
    onClick: (e) => {
      e.stopPropagation();
      if (btn.disabled || btn.classList.contains('busy')) return;
      const next = btn.getAttribute('aria-checked') !== 'true';
      btn.setChecked(next);
      onChange?.(next);
    },
  }, h('span', { class: 'toggle-knob' }));
  btn.setChecked = (v) => btn.setAttribute('aria-checked', v ? 'true' : 'false');
  btn.setBusy = (v) => btn.classList.toggle('busy', !!v);
  return btn;
}

export function pageHeader({ title = '', back, center = false, actions = [], sub, titleEl } = {}) {
  const fallback = typeof back === 'string' ? back : '#/devices';
  return h('header', { class: ['page-header', center && 'center', back && 'has-back'] },
    back ? h('button', { class: 'icon-btn back-btn', type: 'button', 'aria-label': 'Back', onClick: () => router.back(fallback) }, icon('back', { size: 26, stroke: 2 })) : null,
    h('div', { class: 'page-header-main' },
      titleEl || h('h1', { class: 'page-title' }, title),
      sub ? h('div', { class: 'page-sub' }, sub) : null),
    h('div', { class: 'page-header-actions' }, actions));
}

export function sectionHead(title, moreHref, moreText = 'More') {
  return h('div', { class: 'section-head' },
    h('h2', null, title),
    moreHref ? h('a', { class: 'more-link', href: moreHref }, moreText, icon('chevron-right', { size: 18 })) : null);
}

export function listRow({ icon: ic, title, sub, href, onClick, badge, right, chevron = true, danger = false } = {}) {
  const tag = href ? 'a' : 'button';
  return h(tag, { class: ['list-row', danger && 'danger'], href, type: href ? null : 'button', onClick },
    ic ? h('span', { class: 'list-row-icon' }, typeof ic === 'string' ? icon(ic, { size: 22 }) : ic) : null,
    h('span', { class: 'list-row-main' },
      h('span', { class: 'list-row-title' }, title),
      sub ? h('span', { class: 'list-row-sub' }, sub) : null),
    badge != null && badge !== '' ? h('span', { class: 'badge' }, String(badge)) : null,
    right || null,
    chevron ? icon('chevron-right', { size: 18, cls: 'list-row-chev' }) : null);
}

/** Status label and colour tone for the printer header, sidebar and badges. */
export function printerStatus(state) {
  const c = state?.connection?.status;
  if (!state || c === 'connecting') return { label: 'Connecting…', tone: 'info' };
  if (c === 'unconfigured') return { label: 'Not set up', tone: 'muted' };
  if (c === 'offline') return { label: 'Offline', tone: 'muted' };
  if (c === 'error') return { label: 'Connection problem', tone: 'danger' };
  const job = state.job || {};
  const label = job.statusLabel || 'Idle';
  const tone = { Busy: 'warn', Preparing: 'warn', Paused: 'warn', Idle: 'accent', Finished: 'accent', Failed: 'danger', Offline: 'muted' }[label] || 'accent';
  return { label, tone };
}

export function statusDot(tone) {
  return h('span', { class: ['dot', `dot-${tone}`], 'aria-hidden': 'true' });
}

/** Logo image from /icons/logo.svg, falling back to the inline mark if it is missing. */
export function logoImg(size = 28) {
  const img = h('img', { class: 'logo-img', src: '/icons/logo.svg', width: size, height: size, alt: '' });
  img.addEventListener('error', () => img.replaceWith(logoMark({ size })), { once: true });
  return img;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const ME_ROUTES = ['me', 'history', 'queue', 'filament', 'device', 'alerts', 'settings', 'notifications', 'phone', 'away', 'cloud', 'about'];
const ROUTES = {
  devices: { load: () => import('./views/devices.js'), tab: 'devices', title: 'Devices', tabbar: true },
  control: { load: () => import('./views/control.js'), tab: 'devices', title: 'Device Control' },
  files: { load: () => import('./views/files.js'), tab: 'files', title: 'Files', tabbar: true },
  models: { load: () => import('./views/models.js'), tab: 'models', title: 'Models', tabbar: true },
};
const ME_TITLES = { me: 'Me', history: 'Printing History', queue: 'Print Queue', filament: 'Filament', device: 'Device Info', alerts: 'Alerts', settings: 'Settings', notifications: 'Notifications', phone: 'Open on Your Phone', away: 'Away From Home', cloud: 'LAN Only and Cloud', about: 'About' };
for (const r of ME_ROUTES) ROUTES[r] = { load: () => import('./views/me.js'), tab: r === 'history' || r === 'queue' ? r : 'me', title: ME_TITLES[r], tabbar: r === 'me' };

function parseHash(hash = location.hash) {
  const raw = (hash || '').replace(/^#/, '') || '/devices';
  const [pathPart, query = ''] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  const route = parts[0] || 'devices';
  const params = Object.fromEntries(new URLSearchParams(query));
  return { route, rest: parts.slice(1), params };
}

function toHash(to) {
  if (!to) return '#/devices';
  if (to.startsWith('#')) return to;
  if (to.startsWith('/')) return `#${to}`;
  return `#/${to}`;
}

let historyIndex = 0;
let current = null;
let mountSeq = 0;
const scrollPositions = new Map();

export const router = {
  navigate(to, { replace = false } = {}) {
    const hash = toHash(to);
    if (hash === location.hash) { render(); return; }
    if (replace) { history.replaceState({ vibeIdx: historyIndex }, '', hash); render(); }
    else location.hash = hash;
  },
  back(fallback = '#/devices') {
    if ((history.state?.vibeIdx ?? 0) > 1) history.back();
    else router.navigate(fallback, { replace: true });
  },
  updateParams(patch = {}) {
    const { route, rest, params } = parseHash();
    const next = { ...params, ...patch };
    for (const k of Object.keys(next)) if (next[k] == null || next[k] === '') delete next[k];
    const q = new URLSearchParams(next).toString();
    const hash = `#/${[route, ...rest].map(encodeURIComponent).join('/')}${q ? `?${q}` : ''}`;
    history.replaceState(history.state, '', hash);
    if (current) current.params = next;
  },
  current() {
    return current ? { route: current.route, params: { ...current.params }, rest: [...current.rest] } : parseHash();
  },
};

function placeholderView(root, info, err) {
  if (err) console.warn(`The ${info.route} page could not load:`, err);
  root.append(h('div', { class: 'page' },
    pageHeader({ title: ROUTES[info.route]?.title || 'Page', back: !ROUTES[info.route]?.tabbar }),
    emptyState({
      icon: 'sparkle',
      title: 'This page is on its way',
      text: 'This part of the dashboard isn’t ready yet. Everything on the Devices page works now.',
      action: h('a', { class: 'btn btn-primary', href: '#/devices' }, 'Go to Devices'),
    })));
}

function unknownView(root) {
  root.append(h('div', { class: 'page' },
    pageHeader({ title: 'Not found', back: true }),
    emptyState({ icon: 'info', title: 'There’s no page here', text: 'The link may be old.', action: h('a', { class: 'btn btn-primary', href: '#/devices' }, 'Go to Devices') })));
}

async function render() {
  if (store.signedOut) return;
  const info = parseHash();
  const seq = ++mountSeq;
  const prevRoute = current?.route ?? null;
  const prevKey = current?.key;

  // Remember where the old page was scrolled to, so Back returns to the same place.
  if (prevKey) scrollPositions.set(prevKey, window.scrollY);

  // Number history entries so Back knows whether there's an in-app page to return to.
  const idx = history.state?.vibeIdx;
  const isBack = typeof idx === 'number' && idx < historyIndex;
  if (typeof idx === 'number') historyIndex = idx;
  else { historyIndex += 1; history.replaceState({ vibeIdx: historyIndex }, '', location.href); }

  // A sheet belongs to the page that opened it (Back on a phone must not leave the print dialog
  // or the video player running over another page).
  closeAllSheets();

  if (current) {
    current.abort.abort();
    for (const fn of current.cleanups.splice(0)) { try { fn(); } catch (err) { console.error(err); } }
  }

  const def = ROUTES[info.route];
  const view = document.getElementById('view');
  const abort = new AbortController();
  const key = location.hash || '#/devices';
  current = { ...info, key, abort, cleanups: [] };
  updateChrome(info.route);

  clear(view, h('div', { class: 'page' }, h('div', { class: 'view-loading' }, skeleton({ height: 28 }), skeleton({ height: 180 }), skeleton({ lines: 3 }))));

  let mod = null;
  let loadErr = null;
  if (def) {
    try { mod = await def.load(); } catch (err) { loadErr = err; }
  }
  if (seq !== mountSeq) return; // a newer navigation won

  const root = h('div', { class: ['view-root', `route-${info.route}`] });
  clear(view, root);
  const ctx = {
    route: info.route,
    params: info.params,
    rest: info.rest,
    prev: prevRoute,
    store,
    signal: abort.signal,
    onCleanup: (fn) => current.cleanups.push(fn),
  };
  try {
    if (!def) unknownView(root);
    else if (!mod || typeof mod.mount !== 'function') placeholderView(root, info, loadErr || new Error('mount() missing'));
    else {
      const cleanup = mod.mount(root, ctx);
      if (typeof cleanup === 'function') current.cleanups.push(cleanup);
    }
  } catch (err) {
    console.error(err);
    clear(root);
    root.append(h('div', { class: 'page' }, pageHeader({ title: def?.title || 'Error', back: true }),
      emptyState({ icon: 'warning', title: 'Something went wrong on this page', text: err?.message || String(err), action: h('button', { class: 'btn', type: 'button', onClick: () => render() }, 'Try again') })));
  }
  document.title = def ? `${def.title} · Vibe Engineering` : 'Vibe Engineering';
  const y = isBack ? scrollPositions.get(key) || 0 : 0;
  window.scrollTo(0, y);
}

// ---------------------------------------------------------------------------
// App shell: sidebar (desktop), bottom tab bar (phone/tablet), banner
// ---------------------------------------------------------------------------

const TABS = [
  { id: 'models', label: 'Models', href: '#/models', icon: 'cube' },
  { id: 'devices', label: 'Devices', href: '#/devices', icon: 'printer' },
  { id: 'files', label: 'Files', href: '#/files', icon: 'files' },
  { id: 'me', label: 'Me', href: '#/me', icon: 'user' },
];
const SIDE_NAV = [
  { id: 'devices', label: 'Devices', href: '#/devices', icon: 'printer' },
  { id: 'models', label: 'Models', href: '#/models', icon: 'cube' },
  { id: 'files', label: 'Files', href: '#/files', icon: 'files' },
  { id: 'history', label: 'History', href: '#/history', icon: 'history' },
  { id: 'queue', label: 'Queue', href: '#/queue', icon: 'queue' },
  { id: 'me', label: 'Me', href: '#/me', icon: 'user' },
];

let sideStatus = null;

function buildShell() {
  const app = document.getElementById('app');
  const sidebar = h('aside', { class: 'sidebar', 'aria-label': 'Main' },
    h('a', { class: 'brand', href: '#/devices' }, logoImg(30), h('span', { class: 'brand-name' }, 'Vibe Engineering')),
    h('nav', { class: 'side-nav' }, SIDE_NAV.map((t) => h('a', { class: 'side-link', href: t.href, dataset: { tab: t.id } }, icon(t.icon, { size: 22 }), h('span', null, t.label)))),
    sideStatus = h('a', { class: 'side-status', href: '#/devices' }));
  const tabbar = h('nav', { class: 'tabbar', 'aria-label': 'Main' },
    TABS.map((t) => h('a', { class: 'tab-link', href: t.href, dataset: { tab: t.id } }, icon(t.icon, { size: 25, stroke: 1.7 }), h('span', null, t.label))));
  const main = h('main', { class: 'main', id: 'main' },
    h('div', { class: 'banner', id: 'banner', role: 'status', hidden: true }, spinner(14), h('span', null, 'Reconnecting…')),
    h('div', { class: 'view', id: 'view' }));
  clear(app, sidebar, main, tabbar);
}

function updateChrome(route) {
  const def = ROUTES[route];
  const tab = def?.tab || 'devices';
  for (const a of $$('[data-tab]')) {
    const active = a.dataset.tab === tab || (a.classList.contains('tab-link') && ['history', 'queue'].includes(tab) && a.dataset.tab === 'me');
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  document.documentElement.classList.toggle('has-tabbar', !!def?.tabbar || !def);
}

function showBanner(show) {
  const b = document.getElementById('banner');
  if (b) b.hidden = !show;
}

function renderSideStatus(state) {
  if (!sideStatus) return;
  const st = printerStatus(state);
  const job = state?.job || {};
  const printing = ['RUNNING', 'PAUSE', 'PREPARE'].includes(job.state);
  clear(sideStatus,
    h('div', { class: 'side-status-name' }, state?.printer?.name || 'Printer'),
    h('div', { class: 'side-status-line' }, statusDot(st.tone), h('span', null, st.label),
      printing && Number.isFinite(job.percent) ? h('span', { class: 'side-status-pct' }, `${Math.round(job.percent)}%`) : null),
    printing ? progressBar(job.percent) : null,
    printing && job.name ? h('div', { class: 'side-status-job' }, job.name) : null);
}

function fatalScreen(err, retry) {
  const view = document.getElementById('view');
  // Restarting it is only good advice on the computer itself: from a phone, a restart without --lan cuts phone access.
  const here = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(location.hostname);
  const advice = here
    ? 'Start it again with “node vibe.mjs ui”, then try again.'
    : 'Check that the computer running it is on and on the same network, then try again.';
  clear(view, h('div', { class: 'page' },
    emptyState({
      icon: 'warning',
      title: 'Can’t reach the dashboard',
      text: `${err?.message || 'The server didn’t answer.'} ${advice}`,
      action: h('button', { class: 'btn btn-primary', type: 'button', onClick: retry }, 'Try again'),
    })));
}

/** The key from a pasted dashboard link ("http://…/?k=KEY") or a bare key; '' when it isn't one. */
export function signInKeyFrom(text) {
  let v = String(text ?? '').trim();
  if (!v) return '';
  const m = v.match(/[?&#]k=([^&#\s]+)/);
  if (m) v = m[1];
  else v = v.replace(/^k=/, '');
  try { v = decodeURIComponent(v); } catch { /* keep it as typed */ }
  return /^[A-Za-z0-9_-]{16,256}$/.test(v) ? v : '';
}

/**
 * Shown once any API call answers 401: the sign-in key was changed ("Sign out other devices" or
 * "ui rotate-token") or this browser's cookie expired. It replaces the whole app, stops every stream,
 * and signs in again with a pasted link or key (it works inside a home-screen app, which has no address bar).
 */
function showSignedOut() {
  mountSeq += 1; // a page that is still loading must not mount over this screen
  closeAllSheets({ force: true });
  if (current) {
    current.abort.abort();
    for (const fn of current.cleanups.splice(0)) { try { fn(); } catch (err) { console.error(err); } }
    current = null;
  }
  window.removeEventListener('hashchange', render);
  document.documentElement.classList.remove('has-tabbar', 'sheet-open');
  document.title = 'Signed out · Vibe Engineering';

  const input = h('input', {
    class: 'text-input', type: 'text', inputmode: 'url', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
    placeholder: 'http://…/?k=… or the key', 'aria-label': 'New link or key', 'aria-describedby': 'signed-out-error',
  });
  const error = h('p', { class: 'signed-out-error', id: 'signed-out-error', role: 'alert', hidden: true });
  const button = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, 'Sign in');
  const fail = (text) => { error.textContent = text; error.hidden = false; button.disabled = false; input.focus(); };

  const form = h('form', {
    class: 'signed-out-form',
    onSubmit: async (e) => {
      e.preventDefault();
      const key = signInKeyFrom(input.value);
      if (!key) { fail('That doesn’t look like the dashboard link or key. Copy the whole link from the computer.'); return; }
      button.disabled = true;
      error.hidden = true;
      // Check the key first, so a wrong one shows a message here instead of the private page.
      let res = null;
      try {
        res = await fetch('/api/state', { headers: { Accept: 'application/json', 'X-Vibe-Token': key }, cache: 'no-store' });
      } catch {
        fail('Can’t reach the dashboard. Check that this device is on the same network as the computer.');
        return;
      }
      if (res.status === 401) { fail('That key doesn’t work. The key may have changed again: copy the newest link from the computer.'); return; }
      // Only the key goes on: this page always signs in to the dashboard it was loaded from.
      location.assign(`/?k=${encodeURIComponent(key)}`);
    },
  }, input, error, button);

  clear(document.getElementById('app'), h('main', { class: 'signed-out' },
    h('div', { class: 'card signed-out-card' },
      h('div', { class: 'signed-out-logo' }, logoImg(48)),
      h('h1', { class: 'signed-out-title' }, 'This device was signed out'),
      h('p', { class: 'signed-out-text' }, 'The dashboard’s sign-in key was changed, so this phone or browser needs the new link.'),
      h('ol', { class: 'steps signed-out-steps' },
        h('li', null, 'On the computer that runs the dashboard, open Me › Open on your phone.'),
        h('li', null, 'Scan the QR code with this device, or copy the link and paste it here.')),
      form,
      h('p', { class: 'signed-out-note' }, 'Using it from an iPhone home-screen icon? Paste the link here to sign the icon in again. If it still asks after that, remove the icon and add it again from the new link.'))));
}

// ---------------------------------------------------------------------------
// Notifications from the server (print finished, failed, paused, printer alerts)
// ---------------------------------------------------------------------------

const BROWSER_NOTIFY_KEY = 'vibe.browserNotify';

/** Whether this browser can show system notifications (they need https or this computer). */
export function browserNotifySupported() {
  return typeof Notification !== 'undefined' && window.isSecureContext;
}

export function browserNotifyOn() {
  try { return browserNotifySupported() && localStorage.getItem(BROWSER_NOTIFY_KEY) === '1' && Notification.permission === 'granted'; } catch { return false; }
}

/** Turn this browser's system notifications on (asks for permission) or off. -> the new state */
export async function setBrowserNotify(on) {
  if (!browserNotifySupported()) return false;
  if (on && Notification.permission !== 'granted') {
    try { await Notification.requestPermission(); } catch { /* old Safari */ }
  }
  const ok = on && Notification.permission === 'granted';
  try { localStorage.setItem(BROWSER_NOTIFY_KEY, ok ? '1' : '0'); } catch { /* private mode */ }
  return ok;
}

function showNotification(n) {
  if (!n || !n.title) return;
  const level = n.level === 'error' ? 'error' : n.level === 'warn' ? 'warn' : n.level === 'ok' ? 'ok' : 'info';
  toast(`${n.title}: ${n.message || ''}`.trim(), level, { timeout: 8000 });
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  if (!browserNotifyOn()) return;
  try {
    new Notification(n.title, { body: n.message || '', icon: '/icons/icon-192.png', tag: `vibe-${n.event || 'note'}` });
  } catch { /* some mobile browsers only allow notifications from a service worker */ }
}

async function boot() {
  buildShell();
  window.vibe = window.vibe || {};
  Object.assign(window.vibe, { store, router, toast, openSheet, confirmSheet, closeAllSheets });
  // F2: the print dialog loads on first use (print-dialog.js replaces this with its own function).
  if (typeof window.vibe.openPrintDialog !== 'function') {
    window.vibe.openPrintDialog = (opts, extra) => import('./components/print-dialog.js').then((m) => m.openPrintDialog(opts, extra));
  }
  store.on('toast', (t) => toast(t?.text, t?.level));
  store.on('notify', showNotification);
  store.on('signedout', showSignedOut);
  store.subscribe(renderSideStatus);

  let attempt = 0;
  let started = false;
  let retryTimer = null;
  const start = async () => {
    clearTimeout(retryTimer);
    if (started) return;
    try {
      await store.fetchState();
    } catch (err) {
      // A sign-in problem (401) already shows the signed-out screen and won't fix itself.
      if (started || store.signedOut) return;
      fatalScreen(err, start);
      retryTimer = setTimeout(start, Math.min(15000, 2000 * 2 ** attempt++));
      return;
    }
    if (started) return;
    started = true;
    store.connect();
    store.loadSettings().catch(() => {});
    window.addEventListener('hashchange', render);
    render();
  };
  await start();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
