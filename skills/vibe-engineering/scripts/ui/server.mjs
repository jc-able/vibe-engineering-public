/**
 * The local dashboard's web server: `node vibe.mjs ui [--lan] [--port N] [--no-open] [--serve] [--require-token]`.
 *
 * Serves the page in ./public, a JSON API, server-sent events and the camera stream. Only this
 * computer can open it unless --lan is given; phones then sign in once with the token in the link
 * (or QR code) the command prints, and keep a cookie. --require-token stops trusting this computer
 * without the link too.
 *
 * Importing this file does nothing by itself: cli() and startServer() do the work.
 * The printer's access code never leaves this process.
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildViewModel, jobNameOf, plateOf } from './normalize.mjs';

const UI_DIR = path.dirname(fileURLToPath(import.meta.url));
const VIBE_FILE = path.join(UI_DIR, '..', 'vibe.mjs');
export const PUBLIC_DIR = path.join(UI_DIR, 'public');

export const DEFAULT_SETTINGS = {
  port: 7420,
  autoTimelapse: true,
  timelapseMode: 'layer',
  timelapseInterval: 6,
  cameraFps: 10,
  cameraWidth: 1280,
  autoLive: true,
  notifyMac: true,
  notifyNtfy: '',
  notifyWebhook: '',
};

const httpUrl = (v, max) => {
  if (typeof v !== 'string' || v.length > max || /\s/.test(v)) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname && !u.username && !u.password;
  } catch {
    return false;
  }
};

const SETTING_RULES = {
  port: v => Number.isInteger(v) && v >= 1024 && v <= 65535,
  autoTimelapse: v => typeof v === 'boolean',
  timelapseMode: v => v === 'layer' || v === 'interval',
  timelapseInterval: v => Number.isFinite(v) && v >= 2 && v <= 120,
  cameraFps: v => Number.isFinite(v) && v >= 1 && v <= 30,
  cameraWidth: v => Number.isInteger(v) && v >= 320 && v <= 3840,
  autoLive: v => typeof v === 'boolean',
  notifyMac: v => typeof v === 'boolean',
  notifyNtfy: v => v === '' || (httpUrl(v, 300) && /\/[A-Za-z0-9_-]{1,64}$/.test(new URL(v).pathname) && !new URL(v).search),
  notifyWebhook: v => v === '' || httpUrl(v, 500),
};

const SETTING_HINTS = {
  port: 'a whole number from 1024 to 65535',
  autoTimelapse: 'true or false',
  timelapseMode: '"layer" (a picture per layer) or "interval" (a picture every few seconds)',
  timelapseInterval: 'seconds from 2 to 120',
  cameraFps: 'frames per second from 1 to 30',
  cameraWidth: 'a width in pixels from 320 to 3840',
  autoLive: 'true or false',
  notifyMac: 'true or false',
  notifyNtfy: 'empty, or an ntfy topic address such as https://ntfy.sh/your-private-topic',
  notifyWebhook: 'empty, or an http(s) address',
};

const COOKIE = 'vibe_ui';
/** Optional modules startServer() loads (tests can pass a shorter list). */
export const MODULE_FILES = ['printer', 'camera', 'files', 'history', 'control', 'internal-storage', 'service', 'qr', 'notify'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const SSE_EVENTS = ['state', 'toast', 'action', 'recorder', 'job', 'notify'];

/** What each optional module is called in error messages ("… isn't available: …"). */
const MODULE_LABELS = {
  printer: 'The printer connection',
  camera: 'The live camera',
  files: 'Files',
  history: 'Printing history',
  control: 'Printer controls',
  internal: 'Printer storage',
  service: 'The background service',
  qr: 'The QR code',
  notify: 'Notifications',
};

// ---------------------------------------------------------------------------
// Pure helpers (exported for the tests)
// ---------------------------------------------------------------------------

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 127.0.0.1, ::1 and ::ffff:127.0.0.1 are this computer. */
export function isLoopback(addr) {
  const a = String(addr || '').toLowerCase();
  return a === '::1' || a === '0:0:0:0:0:0:0:1' || /^127\.\d+\.\d+\.\d+$/.test(a) || /^::ffff:127\.\d+\.\d+\.\d+$/.test(a);
}

/** "Host" header -> {hostname, port} ("[::1]:7420" -> {hostname: "[::1]", port: 7420}), or null when malformed. */
export function parseHostHeader(host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h || /[\s/\\@?#]/.test(h)) return null;
  let hostname;
  let port = null;
  if (h.startsWith('[')) {
    const i = h.indexOf(']');
    if (i < 0) return null;
    hostname = h.slice(0, i + 1);
    const rest = h.slice(i + 1);
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return null;
      port = Number(rest.slice(1));
    }
  } else {
    const parts = h.split(':');
    if (parts.length > 2) return null;
    hostname = parts[0];
    if (parts.length === 2) {
      if (!/^\d{1,5}$/.test(parts[1])) return null;
      port = Number(parts[1]);
    }
  }
  hostname = hostname.replace(/\.$/, '');
  return hostname ? { hostname, port } : null;
}

export function isLoopbackHost(host) {
  const p = parseHostHeader(host);
  return !!p && LOOPBACK_HOSTS.has(p.hostname);
}

/**
 * DNS-rebinding defence: the Host header must name this computer (localhost, 127.0.0.1, [::1],
 * one of its IPv4 addresses, or its hostname / hostname.local), on our port when a port is given.
 */
export function isAllowedHost(host, { hostnames = [], ips = [], port } = {}) {
  const p = parseHostHeader(host);
  if (!p) return false;
  if (port !== undefined && port !== null && p.port !== null && p.port !== Number(port)) return false;
  if (LOOPBACK_HOSTS.has(p.hostname)) return true;
  if (ips.some(ip => String(ip).toLowerCase() === p.hostname)) return true;
  return hostnames.some(n => String(n).toLowerCase().replace(/\.$/, '') === p.hostname);
}

export function parseCookies(header) {
  const out = Object.create(null);
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (!key || key in out) continue;
    let value = part.slice(i + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/** A request a local proxy or tunnel passed on (Tailscale Serve, ngrok, Caddy...): not this computer's own. */
export function viaProxy(headers = {}) {
  return ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'via'].some(h => headers[h] !== undefined);
}

/** Constant-time token comparison (hashing first so different lengths take the same time). */
export function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

/** CSRF rule: every POST carries `X-Vibe-UI: 1`, and an Origin header (when sent) names this same host. */
export function csrfOk(method, headers = {}) {
  const m = String(method || '').toUpperCase();
  if (m === 'GET' || m === 'HEAD') return true;
  if (headers['x-vibe-ui'] !== '1') return false;
  const origin = headers.origin;
  if (origin !== undefined && origin !== null) {
    let u;
    try {
      u = new URL(String(origin));
    } catch {
      return false;
    }
    if (u.host.toLowerCase() !== String(headers.host || '').toLowerCase()) return false;
  }
  return true;
}

/** Map a URL path to a file inside `root`, or null for anything that tries to leave it (or names a dotfile). */
export function resolveStatic(root, urlPath) {
  let p;
  try {
    p = decodeURIComponent(String(urlPath || '/').split('?')[0]);
  } catch {
    return null;
  }
  if (p.includes('\0') || p.includes('\\')) return null;
  if (p === '' || p === '/') p = '/index.html';
  const segs = p.split('/').filter(Boolean);
  if (!segs.length || segs.some(s => s === '..' || s.startsWith('.'))) return null;
  const base = path.resolve(root);
  const abs = path.resolve(base, ...segs);
  return abs.startsWith(base + path.sep) ? abs : null;
}

/** "bytes=0-99" -> {start, end}; null = send the whole file; 'unsatisfiable' = answer 416. */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
    if (m[2] !== '' && end < start) return null;
    end = Math.min(end, size - 1);
  }
  if (size <= 0 || start >= size) return 'unsatisfiable';
  return { start, end };
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.stl': 'model/stl',
  '.3mf': 'application/vnd.ms-package.3dmanifest+xml',
};

export function contentType(file) {
  return TYPES[path.extname(String(file)).toLowerCase()] || 'application/octet-stream';
}

/** Content-Disposition with an ASCII fallback and the full UTF-8 name. */
export function contentDisposition(name, kind = 'attachment') {
  const base = path.basename(String(name || 'download')).replace(/[\u0000-\u001f\u007f"\\/]/g, '_') || 'download';
  const ascii = base.replace(/[^\x20-\x7e]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
}

/**
 * A copy of the merged report safe to show in a browser: the serial, the printer's address and
 * the access code are masked wherever they appear, and every `sn`/`ip` field is hidden.
 */
export function maskRaw(raw, { serial, host, code } = {}) {
  const maskSn = s => (typeof s === 'string' && s.length >= 8 ? `${s.slice(0, 3)}…${s.slice(-3)}` : s ? '•••' : s);
  const reps = [];
  if (code && String(code).length >= 4) reps.push([String(code), '••••••••']);
  if (serial && String(serial).length >= 4) reps.push([String(serial), maskSn(String(serial))]);
  if (host && String(host).length >= 3) reps.push([String(host), 'printer-address']);
  const walk = (v, key) => {
    if (Array.isArray(v)) return v.map(x => walk(x, key));
    if (isObj(v)) {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = walk(x, k);
      return o;
    }
    if (key === 'sn' && typeof v === 'string') return maskSn(v);
    if (key === 'ip') return typeof v === 'number' ? 0 : '•••';
    if (typeof v === 'string') {
      let s = v;
      for (const [a, b] of reps) s = s.split(a).join(b);
      return s;
    }
    return v;
  };
  return walk(raw, '');
}

/** Normalise and check a settings patch: {ok, values} or {ok:false, error}. Numeric strings are accepted. */
export function validateSettingsPatch(patch) {
  if (!isObj(patch)) return { ok: false, error: 'Send the settings as a JSON object.' };
  const values = {};
  for (const [k, raw] of Object.entries(patch)) {
    if (!(k in SETTING_RULES)) return { ok: false, error: `"${k}" isn't a setting.` };
    let v = raw;
    if (typeof DEFAULT_SETTINGS[k] === 'number' && typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) v = Number(v);
    if (typeof DEFAULT_SETTINGS[k] === 'boolean' && (v === 'true' || v === 'false')) v = v === 'true';
    if (!SETTING_RULES[k](v)) return { ok: false, error: `${k} must be ${SETTING_HINTS[k]}.` };
    values[k] = v;
  }
  return { ok: true, values };
}

/** This computer's IPv4 addresses (not loopback). */
export function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const a of list || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (v4 && !a.internal) out.push(a.address);
    }
  }
  return [...new Set(out)];
}

const TAILSCALE_BINS = ['tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/bin/tailscale'];

/** Picks the fields we use from `tailscale status --json` (never the account or other devices). */
export function parseTailscaleStatus(json) {
  let j;
  try {
    j = typeof json === 'string' ? JSON.parse(json) : json;
  } catch {
    return null;
  }
  if (!isObj(j)) return null;
  const self = isObj(j.Self) ? j.Self : {};
  const dnsName = typeof self.DNSName === 'string' ? self.DNSName.replace(/\.$/, '').toLowerCase() : '';
  const ips = (Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : []).filter(ip => /^100\.\d+\.\d+\.\d+$/.test(ip));
  return {
    installed: true,
    running: j.BackendState === 'Running',
    dnsName: /^[a-z0-9.-]+\.ts\.net$/.test(dnsName) ? dnsName : null,
    ips,
  };
}

/** This computer's Tailscale name and address, if Tailscale is installed (cached for a minute). */
let tailscaleCache = { at: 0, value: null, pending: null };
export function tailscaleInfo({ maxAgeMs = 60000 } = {}) {
  if (tailscaleCache.value && Date.now() - tailscaleCache.at < maxAgeMs) return Promise.resolve(tailscaleCache.value);
  if (tailscaleCache.pending) return tailscaleCache.pending;
  const tryBin = i =>
    new Promise(resolve => {
      if (i >= TAILSCALE_BINS.length) return resolve({ installed: false, running: false, dnsName: null, ips: [] });
      execFile(TAILSCALE_BINS[i], ['status', '--json'], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err && err.code === 'ENOENT') return resolve(tryBin(i + 1));
        const parsed = parseTailscaleStatus(stdout);
        resolve(parsed || { installed: true, running: false, dnsName: null, ips: [] });
      });
    });
  tailscaleCache.pending = tryBin(0).then(value => {
    tailscaleCache = { at: Date.now(), value, pending: null };
    return value;
  });
  return tailscaleCache.pending;
}

/** ["mymac", "mymac.local"] for the allow-list and the phone links. */
export function localHostnames() {
  const h = String(os.hostname() || '').toLowerCase().replace(/\.$/, '');
  if (!h) return [];
  const base = h.replace(/\.local$/, '');
  return [...new Set([h, base, `${base}.local`])];
}

/** Links a phone on the same network can open (each LAN IPv4 and hostname.local), with the sign-in token. */
export function phoneUrls(port, token) {
  const q = token ? `/?k=${encodeURIComponent(token)}` : '/';
  const ips = lanAddresses().filter(ip => !ip.startsWith('169.254.'));
  const names = localHostnames().filter(n => n.endsWith('.local') && /^[a-z0-9.-]+$/.test(n));
  return [...ips.map(ip => `http://${ip}:${port}${q}`), ...names.slice(0, 1).map(n => `http://${n}:${port}${q}`)];
}

// ---------------------------------------------------------------------------
// Shared context
// ---------------------------------------------------------------------------

function reasonOf(e, file) {
  if (!e) return 'unknown error';
  if ((e.code === 'ERR_MODULE_NOT_FOUND' || e.code === 'MODULE_NOT_FOUND') && (!file || String(e.message).includes(file))) return 'its file is missing from this copy of the skill';
  return String(e.message || e).split('\n')[0].slice(0, 200);
}

function createSettings(vibe, file, bus) {
  let cache = null;
  const read = () => {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isObj(j)) return {};
      const known = {};
      for (const [k, v] of Object.entries(j)) if (k in SETTING_RULES && SETTING_RULES[k](v)) known[k] = v;
      return known;
    } catch {
      return {};
    }
  };
  return {
    get() {
      if (!cache) cache = { ...DEFAULT_SETTINGS, ...read() };
      return { ...cache };
    },
    update(patch) {
      const r = validateSettingsPatch(patch);
      if (!r.ok) return r;
      const next = { ...this.get(), ...r.values };
      vibe.writeFileAtomic(file, JSON.stringify(next, null, 2) + '\n', 0o600);
      cache = next;
      bus.emit('settings', { ...next });
      return { ok: true, settings: { ...next } };
    },
  };
}

/** How a file looks from outside: a new inode, size or mtime means it was written again. */
function fileStamp(file) {
  try {
    const st = fs.statSync(file);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

/**
 * Getter and setter for ctx.printerEnv: printer.env is read again when it changes (looked at most
 * every 2 s), so `vibe.mjs configure` reaches a running dashboard. Setting a value pins it (tests).
 */
function printerEnvSource(vibe, { checkEveryMs = 2000 } = {}) {
  const file = vibe.paths().env;
  let stamp = null;
  let value = null;
  let checkedAt = 0;
  let pinned = false;
  return {
    get() {
      if (pinned) return value;
      if (stamp === null || Date.now() - checkedAt >= checkEveryMs) {
        checkedAt = Date.now();
        const now = fileStamp(file);
        if (now !== stamp) {
          stamp = now;
          value = vibe.readPrinterEnv();
        }
      }
      return value;
    },
    set(v) {
      pinned = true;
      value = v;
    },
  };
}

/** The ctx object every module factory receives (see SPEC "Shared runtime context"). */
export async function createContext({ quiet = false } = {}) {
  const vibe = await import(pathToFileURL(VIBE_FILE).href);
  const cfg = vibe.loadConfig();
  const workspace = cfg.workspace || vibe.defaultWorkspace();
  const home = vibe.vibeHome();
  const ui = path.join(home, 'ui');
  const dirs = { ui, cache: path.join(ui, 'cache'), bin: path.join(ui, 'bin') };
  const files = {
    settings: path.join(ui, 'settings.json'),
    auth: path.join(ui, 'auth.json'),
    history: path.join(workspace, 'history.json'),
    log: path.join(ui, 'ui.log'),
  };
  const bus = new EventEmitter();
  bus.setMaxListeners(200);
  const ctx = { vibe, cfg, workspace, dirs, files, bus };
  Object.defineProperty(ctx, 'printerEnv', { enumerable: true, ...printerEnvSource(vibe) });
  const homeDir = os.homedir();
  ctx.redact = text => {
    let s = String(text ?? '');
    const env = ctx.printerEnv || {};
    const code = env.BAMBU_TOKEN;
    if (code && code.length >= 4) s = s.split(code).join('••••••••');
    const serial = env.BAMBU_SERIAL;
    if (serial && serial.length >= 6) s = s.split(serial).join(vibe.maskSerial ? vibe.maskSerial(serial) : '•••');
    s = s.replace(/(bblp:)[^@\s]+@/gi, '$1••••@');
    // Paths in error messages: show ~ instead of the account's home folder.
    if (homeDir && homeDir.length > 1) s = s.split(homeDir).join('~');
    return s;
  };
  ctx.log = msg => {
    if (quiet) return;
    process.stderr.write(`[${new Date().toISOString()}] ${ctx.redact(msg)}\n`);
  };
  ctx.runtimeRequire = name => {
    const req = createRequire(path.join(vibe.paths().runtime, 'noop.js'));
    try {
      return req(name);
    } catch (e) {
      if (e && e.code === 'MODULE_NOT_FOUND') throw new Error(`The ${name} package isn't installed. Run: node vibe.mjs install`);
      throw e;
    }
  };
  ctx.settings = createSettings(vibe, files.settings, bus);
  return ctx;
}

function loadOrCreateToken(vibe, file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && typeof j.token === 'string' && j.token.length >= 32) return j.token;
  } catch {}
  return rotateToken(vibe, file);
}

/** A new sign-in key: every phone and browser signed in with the old one has to open a new link. */
export function rotateToken(vibe, file) {
  const token = crypto.randomBytes(32).toString('base64url');
  vibe.writeFileAtomic(file, JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2) + '\n', 0o600);
  return token;
}

/**
 * The current token, re-read from auth.json at most every 2 s (so `ui rotate-token` reaches a
 * running server). The token itself is compared, not the file's mtime: two writes within one
 * coarse filesystem clock tick can share an mtime. onChange(token) runs after every new token.
 */
export function tokenSource(vibe, file, { onChange = () => {}, checkEveryMs = 2000 } = {}) {
  let token = loadOrCreateToken(vibe, file);
  let checkedAt = Date.now();
  const changed = () => {
    try {
      onChange(token);
    } catch {}
  };
  return {
    get() {
      if (Date.now() - checkedAt >= checkEveryMs) {
        checkedAt = Date.now();
        const next = loadOrCreateToken(vibe, file);
        if (next !== token) {
          token = next;
          changed();
        }
      }
      return token;
    },
    rotate() {
      token = rotateToken(vibe, file);
      checkedAt = Date.now();
      changed();
      return token;
    },
  };
}

async function importModule(name) {
  const file = `${name}.mjs`;
  try {
    return { mod: await import(new URL(`./${file}`, import.meta.url).href) };
  } catch (e) {
    return { error: reasonOf(e, file) };
  }
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function smallPage(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light"><title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark;--bg:#0F1011;--surface:#1C1D1F;--text:#F5F6F7;--text2:#9BA0A6;--accent:#22C55E}
@media (prefers-color-scheme: light){:root{color-scheme:light;--bg:#F4F5F6;--surface:#FFFFFF;--text:#111214;--text2:#5B6067}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;padding:16px;box-sizing:border-box}
main{max-width:440px;background:var(--surface);border-radius:18px;padding:28px}
h1{font-size:24px;margin:0 0 12px}p{color:var(--text2);margin:0 0 12px}code{color:var(--accent)}
p.err{color:#EF4444}form{display:grid;gap:10px;margin-top:16px}label{font-weight:600}
input{font:inherit;padding:12px;border-radius:12px;border:1px solid var(--text2);background:var(--bg);color:var(--text);min-height:44px;box-sizing:border-box;width:100%}
button{font:inherit;font-weight:600;min-height:44px;border:0;border-radius:12px;background:var(--accent);color:#0F1011}
</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

/**
 * The page for a device that isn't signed in. Its form needs no script (the page's rules allow
 * none inline): it sends ?k=<what was pasted>, which the server reads as a link or a bare key.
 * That also lets a home-screen app, which has no address bar, sign in again after a new key.
 */
function privatePage({ wrongKey = false, requireToken = false } = {}) {
  const how = requireToken
    ? '<p>Every device needs its private link, the computer running it included. On that computer, <code>node vibe.mjs ui link</code> shows it.</p>'
    : '<p>Only the computer running it can open it directly.</p><p>To open it on this device, scan the QR code that <code>node vibe.mjs ui --lan</code> shows on that computer, or open the link it prints.</p>';
  return smallPage(
    'This dashboard is private',
    `${wrongKey ? '<p class="err">That link or key is not the current one. Get the newest link on the computer that runs the dashboard (Me › Open on your phone).</p>' : ''}${how}` +
      '<form method="get" action="/"><label for="k">Or paste the link or key here</label>' +
      '<input id="k" name="k" type="text" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" required>' +
      '<button type="submit">Sign in</button></form>',
  );
}

/** What someone pasted (a whole sign-in link, "?k=…" or the bare key) -> the key. */
export function keyFromInput(value) {
  const v = String(value ?? '').trim();
  if (!v) return '';
  const m = /[?&]k=([^&#\s]*)/.exec(v);
  if (!m) return v;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

const MISSING_PAGE = smallPage('The dashboard page is missing', '<p>The server is running, but its page files (<code>scripts/ui/public</code>) are not in this copy of the skill. Reinstall the skill and try again.</p>');

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), ...extraHeaders });
  res.end(body);
}

function sendText(res, status, type, body, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), ...extraHeaders });
  res.end(body);
}

function setSecurityHeaders(res, req) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  // Browsers ignore this header on plain-HTTP pages other than localhost and log an error for it.
  if (!req || isLoopbackHost(req.headers && req.headers.host)) res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
}

/** Serve a file with HTTP Range support (206 / 416), for videos and downloads. */
export async function serveFile(req, res, file, { type, filename, disposition = 'attachment', cacheControl = 'private, max-age=3600' } = {}) {
  let st;
  try {
    st = await fsp.stat(file);
  } catch {
    return sendJson(res, 404, { ok: false, error: 'That file is no longer available.' });
  }
  if (!st.isFile()) return sendJson(res, 404, { ok: false, error: 'That file is no longer available.' });
  const size = st.size;
  const headers = { 'Content-Type': type || contentType(file), 'Accept-Ranges': 'bytes', 'Cache-Control': cacheControl, 'Last-Modified': st.mtime.toUTCString() };
  if (filename) headers['Content-Disposition'] = contentDisposition(filename, disposition);
  const range = parseRange(req.headers.range, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
    return res.end();
  }
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range) {
    ({ start, end } = range);
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = size === 0 ? 0 : end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || size === 0) return res.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('The request is too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const v = JSON.parse(text);
        resolve(isObj(v) ? v : {});
      } catch {
        reject(Object.assign(new Error("The request body isn't valid JSON."), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/** Upload size limit: MakerWorld project files are rarely over 100 MB. */
const UPLOAD_LIMIT = 512 * 1024 * 1024;
const MAX_UPLOADS = 2;
let uploadsInFlight = 0;
// Node cuts any request whose body takes longer than 5 minutes; 512 MB from a phone away from home
// can take far longer. A stalled upload is caught by its own idle timer instead.
const REQUEST_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const UPLOAD_IDLE_MS = 60 * 1000;

/** Free bytes on the disk that holds dir, or null when the platform can't tell. */
function freeBytes(dir) {
  try {
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

/**
 * Stream a request body into a file, refusing more than `limit` bytes. Fails with status 408 when
 * no data arrives for idleMs (a phone that slept mid-upload never sends 'aborted', and its upload
 * slot would stay taken).
 */
export function receiveFile(req, dest, limit, { idleMs = UPLOAD_IDLE_MS } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let failed = false;
    let idle = null;
    const out = fs.createWriteStream(dest, { mode: 0o600 });
    const fail = err => {
      clearTimeout(idle);
      if (failed) return;
      failed = true;
      req.unpipe(out);
      out.destroy();
      reject(err);
    };
    const waitForData = () => {
      clearTimeout(idle);
      idle = setTimeout(() => fail(Object.assign(new Error(`The upload stalled: nothing arrived for ${Math.round(idleMs / 1000)} seconds. Try again on a steadier connection.`), { status: 408 })), idleMs);
      if (idle.unref) idle.unref();
    };
    waitForData();
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        fail(Object.assign(new Error(`That file is larger than ${Math.round(limit / 1048576)} MB.`), { status: 413 }));
        return;
      }
      waitForData();
    });
    req.on('end', () => clearTimeout(idle));
    req.on('aborted', () => fail(new Error('The upload was interrupted.')));
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => {
      clearTimeout(idle);
      if (failed) return;
      if (!size) return fail(new Error('The uploaded file is empty.'));
      resolve(size);
    });
    req.pipe(out);
  });
}

/** Run a vibe.mjs queue call; its errors ("no job "x" in the queue") become 400 answers in plain sentences. */
function asUserError(fn) {
  try {
    return fn();
  } catch (e) {
    const m = String((e && e.message) || e);
    throw Object.assign(new Error(`${m.charAt(0).toUpperCase()}${m.slice(1)}${/[.!?]$/.test(m) ? '' : '.'}`), { status: 400 });
  }
}

function withTimeout(promise, ms, fallback) {
  let t;
  return Promise.race([Promise.resolve(promise), new Promise(r => (t = setTimeout(() => r(fallback), ms)))]).finally(() => clearTimeout(t));
}

/**
 * Start the dashboard. Returns {url, urls, port, close()}.
 * port: number (0 = any free port; default settings.port); lan: listen on every interface;
 * open: open the browser; quiet: no log lines; publicDir: the page files and modules: which optional
 * modules to load (tests use both to stay independent of the rest); requireToken: this computer
 * needs the private link too (for setups where a proxy or tunnel makes outside requests look local).
 */
export async function startServer({ port, lan = false, open = false, quiet = false, publicDir = PUBLIC_DIR, modules = MODULE_FILES, requireToken = false } = {}) {
  const ctx = await createContext({ quiet });
  const { vibe, bus } = ctx;
  fs.mkdirSync(ctx.dirs.ui, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(ctx.dirs.ui, 0o700);
  } catch {}
  // Live streams (events, camera) opened with the sign-in key. A new key ends the ones opened with
  // the old key, so a signed-out device stops getting live data; streams from this computer stay.
  const keyStreams = new Set();
  const endOldStreams = current => {
    let ended = 0;
    for (const st of keyStreams) {
      if (tokensEqual(st.token, current)) continue;
      keyStreams.delete(st);
      ended += 1;
      try {
        st.end();
      } catch {}
    }
    if (ended) ctx.log(`sign-in key replaced: closed ${ended} live view${ended === 1 ? '' : 's'} opened with the old key`);
  };
  const tokens = tokenSource(vibe, ctx.files.auth, { onChange: endOldStreams });
  const trackKeyStream = (kind, res, end) => {
    if (kind !== 'token') return;
    const st = { token: tokens.get(), end };
    keyStreams.add(st);
    res.on('close', () => keyStreams.delete(st));
  };
  const settings = ctx.settings.get();
  const wantPort = port === undefined || port === null ? settings.port : Number(port);
  if (!Number.isInteger(wantPort) || wantPort < 0 || wantPort > 65535) throw new Error(`"${port}" isn't a port number. Use --port 7420.`);

  // Modules: each one is optional; a missing or broken one only disables its routes.
  const missing = {};
  const [printerM, cameraM, filesM, historyM, controlM, internalM, serviceM, qrM, notifyM] = await Promise.all(
    MODULE_FILES.map(name => (modules.includes(name) ? importModule(name) : { error: 'it is turned off for this run' })),
  );
  const make = (name, imported, factory) => {
    if (imported.error) {
      missing[name] = imported.error;
      return null;
    }
    try {
      return factory(imported.mod);
    } catch (e) {
      missing[name] = reasonOf(e);
      return null;
    }
  };
  const internal = make('internal', internalM, m => m.createInternalStorage(ctx));
  const printer = make('printer', printerM, m => m.createPrinter(ctx));
  const camera = make('camera', cameraM, m => m.createCamera(ctx));
  const files = make('files', filesM, m => m.createFiles(ctx, { internal, printer }));
  const history = make('history', historyM, m => m.createHistory(ctx, { camera, files, printer }));
  const control = make('control', controlM, m => m.createControl(ctx));
  const notify = make('notify', notifyM, m => m.createNotifier(ctx));
  const service = make('service', serviceM, m => {
    if (typeof m.serviceStatus !== 'function') throw new Error('serviceStatus is missing');
    return m;
  });
  const qr = make('qr', qrM, m => {
    if (typeof m.qrSvg !== 'function') throw new Error('qrSvg is missing');
    return m;
  });
  for (const [name, why] of Object.entries(missing)) ctx.log(`${MODULE_LABELS[name] || name} isn't available: ${why}`);

  // Things the view model shows that the printer report doesn't carry.
  let queueCache = { mtime: -1, count: 0 };
  const queueCount = () => {
    try {
      const f = vibe.queueFile(ctx.cfg);
      const st = fs.statSync(f);
      if (st.mtimeMs !== queueCache.mtime) queueCache = { mtime: st.mtimeMs, count: vibe.loadQueue(f).jobs.filter(j => j.status === 'queued').length };
      return queueCache.count;
    } catch {
      return 0;
    }
  };
  let camCache = { at: 0, value: undefined };
  const cameraInfo = () => {
    if (!camera || typeof camera.status !== 'function') return undefined;
    if (Date.now() - camCache.at > 10000) {
      try {
        const s = camera.status();
        camCache = { at: Date.now(), value: { available: !!s.available, transport: s.transport || null } };
      } catch {
        camCache = { at: Date.now(), value: undefined };
      }
    }
    return camCache.value;
  };
  ctx.extras = raw => {
    const p = (raw && raw.print) || {};
    let thumbUrl = null;
    if (files && typeof files.jobThumb === 'function' && p.subtask_name) {
      try {
        thumbUrl = files.jobThumb(p.subtask_name, plateOf(p)) || null;
      } catch {}
    }
    let recorder = null;
    if (history && typeof history.recorder === 'function') {
      try {
        recorder = history.recorder() || null;
      } catch {}
    }
    const out = { thumbUrl, recorder, queueCount: queueCount() };
    const cam = cameraInfo();
    if (cam) out.camera = cam;
    return out;
  };

  const unavailable = name => `${MODULE_LABELS[name] || name} isn't available: ${missing[name] || 'it did not start'}`;
  const stateNow = () => {
    if (printer) return printer.state();
    return buildViewModel({}, { version: vibe.VERSION, connection: { status: 'error', message: unavailable('printer'), lastReportAt: null }, queueCount: queueCount() });
  };

  // Host allow-list (refreshed every 30 s in case the network changes).
  let actualPort = wantPort;
  let hostCache = { at: 0, value: null, tsName: null };
  // Tailscale can come up after the dashboard (both start at login), so its name is looked up again
  // while it is unknown or older than a minute; the allow-list is rebuilt when the name changes.
  const refreshTailscale = (maxAgeMs = 60000) =>
    tailscaleInfo({ maxAgeMs })
      .then(v => {
        if (((v && v.dnsName) || null) !== hostCache.tsName) hostCache = { at: 0, value: null, tsName: null };
        return v;
      })
      .catch(() => null);
  const allowOpts = () => {
    if (!hostCache.value || Date.now() - hostCache.at > 30000) {
      const ts = tailscaleCache.value;
      const hostnames = localHostnames();
      // The Tailscale name only reaches this server from the tailnet; it still needs the token.
      if (ts && ts.dnsName) hostnames.push(ts.dnsName);
      hostCache = { at: Date.now(), value: { hostnames, ips: lanAddresses(), port: actualPort }, tsName: (ts && ts.dnsName) || null };
      if (lan && (!ts || !ts.dnsName || Date.now() - tailscaleCache.at > 60000)) refreshTailscale();
    }
    return hostCache.value;
  };

  const authKind = req => {
    if (!requireToken && isLoopback(req.socket.remoteAddress) && isLoopbackHost(req.headers.host) && !viaProxy(req.headers)) return 'loopback';
    const cookie = parseCookies(req.headers.cookie)[COOKIE];
    const header = req.headers['x-vibe-token'];
    const token = tokens.get();
    if (tokensEqual(cookie, token) || tokensEqual(typeof header === 'string' ? header : '', token)) return 'token';
    return null;
  };

  // Printer storage check (it may build a helper or ask the printer, so it is cached and time-limited).
  let internalCache = { at: 0, value: null, pending: null };
  const internalStatus = async () => {
    if (!internal || typeof internal.available !== 'function') return { ok: false, reason: unavailable('internal') };
    const fresh = internalCache.value && Date.now() - internalCache.at < (internalCache.value.ok ? 300000 : 60000);
    if (fresh) return internalCache.value;
    if (!internalCache.pending) {
      internalCache.pending = Promise.resolve()
        .then(() => internal.available())
        .then(v => ({ ok: !!(v && v.ok), reason: (v && v.reason) || '' }))
        .catch(e => ({ ok: false, reason: ctx.redact(reasonOf(e)) }))
        .then(v => {
          internalCache = { at: Date.now(), value: v, pending: null };
          return v;
        });
    }
    return withTimeout(internalCache.pending, 2500, internalCache.value || { ok: null, reason: 'Still checking the printer storage.' });
  };

  // Slice info for queued files, cached by path and modification time.
  const sliceCache = new Map();
  const sliceInfo = async file => {
    if (!files || typeof files.sliceInfo !== 'function' || !file) return null;
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return null;
    }
    const hit = sliceCache.get(file);
    if (hit && hit.mtime === st.mtimeMs) return hit.value;
    let value = null;
    try {
      value = (await files.sliceInfo(file)) || null;
    } catch {}
    sliceCache.set(file, { mtime: st.mtimeMs, value });
    return value;
  };

  const queuePath = () => vibe.queueFile(ctx.cfg);
  const queueJobs = async () => {
    const q = vibe.loadQueue(queuePath());
    return Promise.all(
      q.jobs.map(async j => {
        let fileId = null;
        if (files && typeof files.idFor === 'function' && j.file) {
          try {
            fileId = files.idFor('local', j.file) || null;
          } catch {}
        }
        const info = await sliceInfo(j.file);
        const plate = info && Array.isArray(info.plates) ? info.plates.find(p => Number(p.index) === Number(j.plate)) : null;
        const started = [...(j.history || [])].reverse().find(h => h && h.event === 'started');
        // A note history.mjs left after the job (e.g. "ended while the dashboard was not watching") shows on the page.
        const lastNote = [...(j.history || [])].reverse().find(h => h && h.event === 'note' && h.note && (!started || String(h.at) >= String(started.at)));
        return {
          id: j.id,
          name: j.name,
          file: j.file ? path.basename(j.file) : null,
          status: j.status,
          copies: j.copies,
          printed: j.printed || 0,
          failed: j.failed || 0,
          plate: j.plate,
          notes: [j.notes, lastNote && lastNote.note].filter(Boolean).join(' · '),
          addedAt: j.added || null,
          startedAt: (started && started.at) || null,
          finishedAt: j.finished || null,
          thumbUrl: fileId ? `/api/files/thumb?id=${encodeURIComponent(fileId)}` : null,
          printTimeSec: (plate && plate.printTimeSec) ?? (info && info.printTimeSec) ?? null,
          weightG: (plate && plate.weightG) ?? (info && info.weightG) ?? null,
          // The filament choice saved with the job ("auto", "external" or one tray per filament).
          ams: Array.isArray(j.ams) || typeof j.ams === 'string' ? j.ams : 'auto',
          fileId,
        };
      }),
    );
  };

  // Server-sent events.
  const clients = new Set();
  const broadcast = (event, data) => {
    if (!clients.size) return;
    const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) {
      try {
        c.write(chunk);
      } catch {}
    }
  };
  const busHandlers = SSE_EVENTS.map(ev => [ev, data => broadcast(ev, data)]);
  for (const [ev, fn] of busHandlers) bus.on(ev, fn);
  const pingTimer = setInterval(() => {
    // Also notices a key replaced on disk (`ui rotate-token`) when no request has come in since.
    tokens.get();
    for (const c of clients) {
      try {
        c.write(': ping\n\n');
      } catch {}
    }
  }, 15000);
  pingTimer.unref();

  const openEvents = (req, res, kind) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    res.write(`event: state\ndata: ${JSON.stringify(stateNow())}\n\n`);
    clients.add(res);
    const done = () => clients.delete(res);
    req.on('close', done);
    res.on('close', done);
    // Out of `clients` first: a write after end() would raise an error on the response.
    trackKeyStream(kind, res, () => {
      done();
      res.end();
    });
  };

  const secrets = () => {
    const e = ctx.printerEnv || {};
    return { serial: e.BAMBU_SERIAL, host: e.PRINTER_HOST, code: e.BAMBU_TOKEN };
  };

  const settingsPayload = async () => {
    const e = ctx.printerEnv || {};
    const model = vibe.normalizeModel(e.BAMBU_MODEL) || null;
    const urls = lan ? phoneUrls(actualPort, tokens.get()) : [];
    let qrSvg = null;
    if (urls[0] && qr) {
      try {
        qrSvg = qr.qrSvg(urls[0], { margin: 2 });
      } catch {}
    }
    let serviceInfo = { supported: false, installed: false, running: false, file: null, label: null, error: service ? undefined : unavailable('service') };
    if (service) {
      try {
        serviceInfo = await withTimeout(service.serviceStatus(ctx), 3000, { ...serviceInfo, error: 'The service check took too long.' });
      } catch (err) {
        serviceInfo.error = ctx.redact(reasonOf(err));
      }
    }
    let ts = { installed: false, running: false, dnsName: null, ips: [] };
    try {
      ts = (await withTimeout(refreshTailscale(), 3500, ts)) || ts;
    } catch {}
    const q = `/?k=${encodeURIComponent(tokens.get())}`;
    const awayUrls = lan && ts.running ? [...(ts.dnsName ? [`http://${ts.dnsName}:${actualPort}${q}`] : []), ...ts.ips.map(ip => `http://${ip}:${actualPort}${q}`)] : [];
    return {
      settings: ctx.settings.get(),
      // settings.port is the saved default; --port or the service can run it elsewhere.
      runningPort: actualPort,
      requireToken: !!requireToken,
      notify: notify ? notify.status() : null,
      away: { tailscale: { installed: ts.installed, running: ts.running, named: !!ts.dnsName }, urls: awayUrls },
      lan: { enabled: !!lan, urls, qrSvg },
      service: serviceInfo,
      printer: {
        name: e.PRINTER_NAME || null,
        model,
        modelName: model ? vibe.modelLabel(model) : null,
        host: e.PRINTER_HOST || null,
        serialMasked: e.BAMBU_SERIAL ? vibe.maskSerial(e.BAMBU_SERIAL) : null,
        configured: !!(e.PRINTER_HOST && e.BAMBU_SERIAL && e.BAMBU_TOKEN),
      },
      version: vibe.VERSION,
      internalStorage: await internalStatus(),
      modules: Object.fromEntries(Object.keys(MODULE_LABELS).map(n => [n, missing[n] ? { ok: false, reason: missing[n] } : { ok: true }])),
    };
  };

  const serveManifest = (req, res, kind) => {
    let base = {};
    try {
      const j = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8'));
      if (isObj(j)) base = j;
    } catch {}
    const tokenized = kind === 'token' && !isLoopback(req.socket.remoteAddress);
    const manifest = {
      name: 'Vibe Engineering',
      short_name: 'Vibe',
      display: 'standalone',
      background_color: '#0F1011',
      theme_color: '#0F1011',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      ],
      ...base,
      id: '/',
      scope: '/',
      start_url: tokenized ? `/?k=${encodeURIComponent(tokens.get())}` : '/',
    };
    sendText(res, 200, 'application/manifest+json; charset=utf-8', JSON.stringify(manifest, null, 2));
  };

  const serveStatic = async (req, res, pathname) => {
    const wanted = pathname === '/favicon.ico' ? '/icons/favicon.svg' : pathname;
    const file = resolveStatic(publicDir, wanted);
    if (!file) return sendText(res, 404, 'text/plain; charset=utf-8', 'Not found');
    let real;
    let rootReal;
    try {
      real = await fsp.realpath(file);
      rootReal = await fsp.realpath(publicDir);
    } catch {
      if (wanted === '/' || wanted === '/index.html') return sendText(res, 503, 'text/html; charset=utf-8', MISSING_PAGE);
      return sendText(res, 404, 'text/plain; charset=utf-8', 'Not found');
    }
    if (!real.startsWith(rootReal + path.sep)) return sendText(res, 404, 'text/plain; charset=utf-8', 'Not found');
    let st;
    try {
      st = await fsp.stat(real);
    } catch {
      return sendText(res, 404, 'text/plain; charset=utf-8', 'Not found');
    }
    if (!st.isFile()) return sendText(res, 404, 'text/plain; charset=utf-8', 'Not found');
    const type = contentType(real);
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const code = /\.(html|js|mjs|css|json|webmanifest)$/i.test(real);
    const headers = { 'Content-Type': type, ETag: etag, 'Cache-Control': code ? 'no-cache' : 'public, max-age=3600' };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(real);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  };

  // The JSON API.
  const api = async (req, res, url, kind) => {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const route = `${method} ${url.pathname}`;
    const q = name => url.searchParams.get(name);
    const need = (mod, name) => {
      if (mod) return true;
      sendJson(res, 503, { ok: false, error: unavailable(name) });
      return false;
    };
    const body = async () => (method === 'POST' ? readBody(req) : {});

    switch (route) {
      case 'GET /api/state':
        return sendJson(res, 200, stateNow());
      case 'GET /api/events':
        return openEvents(req, res, kind);
      case 'GET /api/camera/stream':
        if (!need(camera, 'camera')) return;
        camera.stream(req, res);
        if (!res.writableEnded) trackKeyStream(kind, res, () => res.destroy());
        return;
      case 'GET /api/camera/snapshot': {
        if (!need(camera, 'camera')) return;
        try {
          const jpeg = await camera.snapshot({ timeoutMs: 8000 });
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': jpeg.length, 'Content-Disposition': `inline; filename="snapshot-${new Date().toISOString().replace(/[:.]/g, '-')}.jpg"` });
          return res.end(jpeg);
        } catch (e) {
          return sendJson(res, 503, { ok: false, error: ctx.redact(reasonOf(e)) });
        }
      }
      case 'GET /api/camera/status':
        if (!need(camera, 'camera')) return;
        return sendJson(res, 200, camera.status());
      case 'POST /api/control': {
        if (!need(control, 'control')) return;
        const b = await body();
        const actions = ['pause', 'resume', 'stop', 'light', 'speed'];
        if (!actions.includes(b.action)) return sendJson(res, 400, { ok: false, error: `Choose one of: ${actions.join(', ')}.` });
        if (b.action === 'stop' && b.confirmed !== true) return sendJson(res, 400, { ok: false, error: 'Confirm before stopping the print: it cannot be resumed.' });
        // confirmed is also the person's yes to the printer tools' question a 409 returned (see control.mjs).
        const r = (await control.run({ action: b.action, value: b.value, confirmed: b.confirmed === true })) || {};
        if (r.needsConfirm) {
          const prompt = ctx.redact(r.prompt || r.message || 'The printer tools ask a person to check the printer first.');
          return sendJson(res, 409, { ok: false, needsConfirm: true, prompt, error: prompt });
        }
        const message = ctx.redact(r.message || (r.ok ? 'Done.' : 'The printer did not accept that.'));
        return sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, message } : { ok: false, error: message, message });
      }
      case 'POST /api/print': {
        if (!need(control, 'control')) return;
        const b = await body();
        if (b.plateConfirmed !== true) return sendJson(res, 400, { ok: false, error: 'Check that the build plate is empty, then tick the box.' });
        let file = null;
        let queueId = null;
        let plate = b.plate;
        if (b.queueId) {
          const job = asUserError(() => vibe.findJob(vibe.loadQueue(queuePath()), String(b.queueId)));
          file = job.file;
          queueId = job.id;
          if (plate === undefined || plate === null) plate = job.plate;
        } else if (b.fileId) {
          if (!need(files, 'files')) return;
          // Files on the printer are copied into the workspace first: prints only start from workspace files.
          const d = files.importForPrint ? await files.importForPrint(String(b.fileId)) : await files.download(String(b.fileId));
          if (!d || !d.path) return sendJson(res, 404, { ok: false, error: 'That file is no longer available.' });
          file = d.path;
        } else return sendJson(res, 400, { ok: false, error: 'Choose a file to print.' });
        if (!/\.3mf$/i.test(file || '')) return sendJson(res, 400, { ok: false, error: 'Only sliced .3mf files can be printed from here.' });
        const plateNo = Number.parseInt(plate ?? 1, 10);
        if (!Number.isInteger(plateNo) || plateNo < 1) return sendJson(res, 400, { ok: false, error: 'The plate number starts at 1.' });
        // ams: "auto" | "external" | [tray per used filament]; control.print checks it. A queue job keeps its own when none is sent.
        const r =
          (await control.print({
            path: file,
            plate: plateNo,
            timelapse: !!b.timelapse,
            bedLeveling: b.bedLeveling !== false,
            plateConfirmed: true,
            queueId,
            ams: b.ams,
            confirmedPrompt: b.confirmedPrompt === true,
          })) || {};
        if (r.needsConfirm) {
          const prompt = ctx.redact(r.prompt || r.message || 'The printer tools ask a person to check the printer first.');
          return sendJson(res, 409, { ok: false, needsConfirm: true, prompt, error: prompt });
        }
        const message = ctx.redact(r.message || (r.ok ? 'The print is starting.' : 'The printer did not start the print.'));
        if (r.ok) bus.emit('refresh');
        return sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, message } : { ok: false, error: message, message });
      }
      case 'POST /api/upload': {
        if (!need(files, 'files')) return;
        if (!files.saveUpload) return sendJson(res, 503, { ok: false, error: unavailable('files') });
        const name = path.basename(String(q('name') || ''));
        if (!/\.(3mf|stl)$/i.test(name)) return sendJson(res, 400, { ok: false, error: 'Upload a .3mf or .stl file.' });
        const declared = Number(req.headers['content-length']);
        const refuse = (status, error) => {
          sendJson(res, status, { ok: false, error }, { Connection: 'close' });
          req.destroy();
        };
        if (Number.isFinite(declared) && declared > UPLOAD_LIMIT) return refuse(413, `That file is larger than ${Math.round(UPLOAD_LIMIT / 1048576)} MB.`);
        if (uploadsInFlight >= MAX_UPLOADS) return refuse(429, 'Another upload is still running. Try again when it finishes.');
        const dir = path.join(ctx.workspace, '.uploads');
        fs.mkdirSync(dir, { recursive: true });
        const free = freeBytes(dir);
        const needBytes = (Number.isFinite(declared) ? declared : UPLOAD_LIMIT) * 2 + 256 * 1024 * 1024;
        if (free !== null && free < needBytes) return refuse(507, 'This computer is nearly out of disk space.');
        const tmp = path.join(dir, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.part`);
        uploadsInFlight += 1;
        try {
          await receiveFile(req, tmp, UPLOAD_LIMIT);
          const r = files.saveUpload(tmp, name);
          if (!r.ok) return sendJson(res, 400, { ok: false, error: r.message });
          ctx.log(`upload: saved ${r.sliced ? 'a sliced file' : 'a model'} (${path.basename(r.path)})`);
          const message = r.sliced ? `${r.name} is ready to print.` : `${r.name} was added to your models. Slice it for your printer to print it.`;
          return sendJson(res, 200, { ok: true, sliced: r.sliced, id: r.id, name: r.name, message });
        } catch (e) {
          if (e.status === 413 || e.status === 408) return refuse(e.status, e.message);
          return sendJson(res, e.status || 400, { ok: false, error: ctx.redact(e.message || 'The upload failed.') });
        } finally {
          uploadsInFlight -= 1;
          fs.rmSync(tmp, { force: true });
        }
      }
      case 'POST /api/slice': {
        if (!need(control, 'control')) return;
        if (!control.slice) return sendJson(res, 503, { ok: false, error: unavailable('control') });
        if (!need(files, 'files')) return;
        const b = await body();
        const file = b.fileId && files.localPath ? await files.localPath(String(b.fileId)) : null;
        if (!file) return sendJson(res, 404, { ok: false, error: 'That model is no longer available.' });
        const r = (await control.slice({ path: file, name: typeof b.name === 'string' ? b.name.slice(0, 120) : undefined })) || {};
        const message = ctx.redact(r.message || (r.ok ? 'Sliced.' : 'The slicer did not finish.'));
        if (!r.ok) return sendJson(res, 400, { ok: false, error: message, message });
        return sendJson(res, 200, { ok: true, message, id: r.path && files.idFor ? files.idFor('local', r.path) : null });
      }
      case 'POST /api/auth/rotate': {
        // Only from this computer: a phone that lost its way must not lock the owner out.
        if (requireToken) return sendJson(res, 403, { ok: false, error: 'This dashboard trusts no device without the link, so replace the key in a terminal on its computer: node vibe.mjs ui rotate-token' });
        if (kind !== 'loopback') return sendJson(res, 403, { ok: false, error: 'Sign other devices out from the computer that runs the dashboard.' });
        // Rotating also ends the live views opened with the old key (onChange -> endOldStreams).
        tokens.rotate();
        ctx.log('sign-in key replaced: other devices are signed out');
        return sendJson(res, 200, { ok: true, message: 'Every other device is signed out. To sign a phone in again, open the new link or QR code. A home-screen icon shows a box: paste the new link there.' });
      }
      case 'POST /api/notify/test': {
        if (!need(notify, 'notify')) return;
        const results = (await notify.test()) || {};
        const failed = Object.entries(results).filter(([, r]) => r && r.ok === false && !r.skipped);
        const sent = Object.entries(results).filter(([, r]) => r && r.ok).map(([k]) => k);
        const names = { browser: 'this page', mac: 'this Mac', ntfy: 'ntfy', webhook: 'the webhook' };
        const message = failed.length
          ? `Sent to ${sent.map(k => names[k] || k).join(', ') || 'nothing'}. Not sent: ${failed.map(([k, r]) => `${names[k] || k} (${ctx.redact(r.error || 'failed')})`).join('; ')}.`
          : `Sent to ${sent.map(k => names[k] || k).join(', ')}.`;
        return sendJson(res, 200, { ok: failed.length === 0, message, results: Object.fromEntries(Object.entries(results).map(([k, r]) => [k, { ok: !!(r && r.ok), error: r && r.error ? ctx.redact(r.error) : undefined }])) });
      }
      case 'GET /api/files': {
        if (!need(files, 'files')) return;
        const kind = q('kind') || 'timelapse';
        const source = q('source') || 'local';
        if (!['timelapse', 'model'].includes(kind)) return sendJson(res, 400, { ok: false, error: 'kind is timelapse or model.' });
        if (!['local', 'printer', 'internal'].includes(source)) return sendJson(res, 400, { ok: false, error: 'source is local, printer or internal.' });
        return sendJson(res, 200, await files.list({ kind, source }));
      }
      case 'GET /api/files/sources':
        if (!need(files, 'files')) return;
        return sendJson(res, 200, await files.sources());
      case 'GET /api/files/thumb': {
        if (!need(files, 'files')) return;
        const t = q('id') ? await files.thumb(q('id')) : null;
        if (!t || !t.body) return sendJson(res, 404, { ok: false, error: 'No thumbnail.' });
        res.writeHead(200, { 'Content-Type': t.type || 'image/png', 'Cache-Control': 'private, max-age=300', 'Content-Length': t.body.length });
        return res.end(req.method === 'HEAD' ? undefined : t.body);
      }
      case 'GET /api/files/media': {
        if (!need(files, 'files')) return;
        const m = q('id') ? await files.media(q('id')) : null;
        if (!m || !m.path) return sendJson(res, 404, { ok: false, error: 'That video is no longer available.' });
        return serveFile(req, res, m.path, { type: m.type || contentType(m.path) });
      }
      case 'GET /api/files/download': {
        if (!need(files, 'files')) return;
        const d = q('id') ? await files.download(q('id')) : null;
        if (!d || !d.path) return sendJson(res, 404, { ok: false, error: 'That file is no longer available.' });
        return serveFile(req, res, d.path, { filename: d.filename || path.basename(d.path), cacheControl: 'private, no-store' });
      }
      case 'POST /api/files/delete': {
        if (!need(files, 'files')) return;
        const b = await body();
        if (!b.id) return sendJson(res, 400, { ok: false, error: 'Choose a file to delete.' });
        const r = (await files.remove(String(b.id))) || {};
        return sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, message: r.message || 'Deleted.' } : { ok: false, error: r.message || 'That file could not be deleted.', message: r.message });
      }
      case 'GET /api/models':
        if (!need(files, 'files')) return;
        return sendJson(res, 200, await files.models());
      case 'GET /api/queue':
        return sendJson(res, 200, await queueJobs());
      case 'POST /api/queue': {
        const b = await body();
        const file = queuePath();
        const qq = vibe.loadQueue(file);
        let message;
        if (b.op === 'move') {
          const job = asUserError(() => vibe.queueMove(qq, String(b.id || ''), b.position));
          message = `Moved ${job.name} to position ${b.position}.`;
        } else if (b.op === 'remove') {
          const job = asUserError(() => vibe.queueRemove(qq, String(b.id || '')));
          message = `Removed ${job.name} from the queue.`;
        } else if (b.op === 'add') {
          if (!need(files, 'files')) return;
          if (!b.fileId) return sendJson(res, 400, { ok: false, error: 'Choose a sliced file to queue.' });
          // ams: "auto" (default) | "external" | [tray per used filament], kept as the queue file writes it ("0,3").
          const amsChoice = controlM.mod && controlM.mod.parseAmsChoice ? controlM.mod.parseAmsChoice(b.ams) : { ams: b.ams == null ? undefined : String(b.ams) };
          if (amsChoice.error) return sendJson(res, 400, { ok: false, error: amsChoice.error });
          const ams = Array.isArray(amsChoice.ams) ? amsChoice.ams.join(',') : amsChoice.ams || 'auto';
          const plateNo = Number.parseInt(b.plate ?? 1, 10);
          if (!Number.isInteger(plateNo) || plateNo < 1) return sendJson(res, 400, { ok: false, error: 'The plate number starts at 1.' });
          const d = files.importForPrint ? await files.importForPrint(String(b.fileId)) : await files.download(String(b.fileId));
          if (!d || !d.path) return sendJson(res, 404, { ok: false, error: 'That file is no longer available.' });
          const plates = ((await sliceInfo(d.path)) || {}).plates || [];
          if (plates.length && !plates.some(p => Number(p.index) === plateNo)) {
            return sendJson(res, 400, { ok: false, error: `That file has no plate ${plateNo}. It has ${plates.length === 1 ? 'one plate' : `plates ${plates.map(p => p.index).join(', ')}`}.` });
          }
          const job = asUserError(() => vibe.queueAdd(qq, { file: d.path, copies: b.copies ?? 1, plate: plateNo, ams }));
          message = plates.length > 1 ? `Added ${job.name}, plate ${plateNo}, to the queue.` : `Added ${job.name} to the queue.`;
        } else return sendJson(res, 400, { ok: false, error: 'op is move, remove or add.' });
        vibe.saveQueue(file, qq);
        bus.emit('refresh');
        return sendJson(res, 200, { ok: true, message });
      }
      case 'GET /api/history':
        if (!need(history, 'history')) return;
        return sendJson(res, 200, await history.list());
      case 'GET /api/hms':
        return sendJson(res, 200, stateNow().hms);
      case 'GET /api/settings':
        return sendJson(res, 200, await settingsPayload());
      case 'POST /api/settings': {
        const r = ctx.settings.update(await body());
        if (!r.ok) return sendJson(res, 400, r);
        bus.emit('refresh');
        return sendJson(res, 200, r);
      }
      case 'GET /api/raw':
        return sendJson(res, 200, maskRaw(printer ? printer.raw() : {}, secrets()));
      default: {
        const known = ['/api/state', '/api/events', '/api/control', '/api/print', '/api/upload', '/api/slice', '/api/notify/test', '/api/auth/rotate', '/api/files/delete', '/api/queue', '/api/settings'];
        if (known.includes(url.pathname)) return sendJson(res, 405, { ok: false, error: 'That method is not allowed here.' });
        return sendJson(res, 404, { ok: false, error: 'There is no such API.' });
      }
    }
  };

  const handle = async (req, res) => {
    setSecurityHeaders(res, req);
    let url;
    try {
      url = new URL(req.url || '/', 'http://dashboard.invalid');
    } catch {
      return sendText(res, 400, 'text/plain; charset=utf-8', 'Bad request');
    }
    const isApi = url.pathname.startsWith('/api/');
    let allowed = isAllowedHost(req.headers.host, allowOpts());
    if (!allowed && lan && /\.ts\.net$/.test((parseHostHeader(req.headers.host) || {}).hostname || '')) {
      // The Tailscale name may have changed or come up since the last look: check once more.
      await withTimeout(refreshTailscale(10000), 3500, null);
      allowed = isAllowedHost(req.headers.host, allowOpts());
    }
    if (!allowed) {
      const msg = 'This address is not allowed. Open the dashboard at the link that vibe.mjs ui prints.';
      return isApi ? sendJson(res, 403, { ok: false, error: msg }) : sendText(res, 403, 'text/plain; charset=utf-8', msg);
    }
    if (req.method === 'OPTIONS') return sendJson(res, 405, { ok: false, error: 'That method is not allowed here.' }, { Allow: 'GET, HEAD, POST' });
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) return sendJson(res, 405, { ok: false, error: 'That method is not allowed here.' }, { Allow: 'GET, HEAD, POST' });
    if (req.method === 'POST' && !csrfOk(req.method, req.headers)) return sendJson(res, 403, { ok: false, error: 'This request was blocked: it did not come from the dashboard page.' });

    // Sign-in link: ?k=<token> sets the cookie and redirects to the same page without the token.
    // The private page's form sends whatever was pasted, so a whole link works as well as the key.
    const k = url.searchParams.get('k') === null ? null : keyFromInput(url.searchParams.get('k'));
    if (k !== null && req.method === 'GET' && tokensEqual(k, tokens.get())) {
      url.searchParams.delete('k');
      // Same page, never another site: "//evil.example" style paths collapse to one slash.
      const location = (url.pathname.replace(/^[/\\]+/, '/') || '/') + url.search;
      res.writeHead(302, { 'Set-Cookie': `${COOKIE}=${tokens.get()}; HttpOnly; SameSite=Lax; Max-Age=31536000; Path=/`, Location: location, 'Cache-Control': 'no-store' });
      return res.end();
    }

    const open = url.pathname === '/manifest.webmanifest' || url.pathname.startsWith('/icons/') || url.pathname === '/favicon.ico';
    const kind = authKind(req);
    if (!kind && !open) {
      if (isApi) return sendJson(res, 401, { ok: false, error: 'This dashboard is private. Open the link that vibe.mjs ui --lan prints.' });
      return sendText(res, 401, 'text/html; charset=utf-8', privatePage({ wrongKey: k !== null, requireToken }));
    }
    if (isApi) return api(req, res, url, kind);
    if (url.pathname === '/manifest.webmanifest') return serveManifest(req, res, kind);
    if (req.method === 'POST') return sendJson(res, 405, { ok: false, error: 'That method is not allowed here.' });
    return serveStatic(req, res, url.pathname);
  };

  // requestTimeout covers receiving a whole request body (Node's default is 5 minutes, too short for
  // a big upload from a phone); headersTimeout keeps its 60 s default against slow-header attacks.
  const server = http.createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, (req, res) => {
    handle(req, res).catch(e => {
      const status = e && Number.isInteger(e.status) ? e.status : 500;
      if (status === 500) ctx.log(`request failed: ${req.method} ${(req.url || '').split('?')[0]}: ${e && e.message}`);
      const message = ctx.redact(status === 500 ? (e && e.message) || 'Something went wrong.' : e.message);
      if (!res.headersSent) sendJson(res, status, { ok: false, error: message });
      else res.destroy();
    });
  });
  server.keepAliveTimeout = 65000;

  await new Promise((resolve, reject) => {
    const onError = e => {
      server.off('listening', onListening);
      if (e.code === 'EADDRINUSE') reject(Object.assign(new Error(`Port ${wantPort} is already in use (is the dashboard already running? Try http://127.0.0.1:${wantPort}/). Choose another with --port ${wantPort + 1}.`), { code: 'EADDRINUSE' }));
      else if (e.code === 'EACCES') reject(Object.assign(new Error(`This user may not use port ${wantPort}. Choose another with --port 7420.`), { code: 'EACCES' }));
      else reject(e);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(wantPort, lan ? '0.0.0.0' : '127.0.0.1');
  }).catch(e => {
    clearInterval(pingTimer);
    for (const [ev, fn] of busHandlers) bus.off(ev, fn);
    throw e;
  });
  actualPort = server.address().port;
  hostCache = { at: 0, value: null, tsName: null };
  // With phone access on, learn this computer's Tailscale name so links from away from home are allowed.
  if (lan) tailscaleInfo().then(() => (hostCache = { at: 0, value: null, tsName: null })).catch(() => {});
  server.on('error', e => ctx.log(`server error: ${e.message}`));

  for (const m of [notify, printer, history]) {
    try {
      m && typeof m.start === 'function' && m.start();
    } catch (e) {
      ctx.log(`could not start a module: ${e.message}`);
    }
  }

  const url = `http://127.0.0.1:${actualPort}/`;
  const localLink = () => `${url}?k=${encodeURIComponent(tokens.get())}`;
  if (open) openBrowser(requireToken ? localLink() : url);

  let closing = null;
  return {
    url,
    port: actualPort,
    get urls() {
      return lan ? phoneUrls(actualPort, tokens.get()) : [];
    },
    /** This computer's sign-in link (needed with requireToken). */
    get localLink() {
      return localLink();
    },
    ctx,
    modules: { printer, camera, files, history, control, internal, service, qr, notify },
    missing: { ...missing },
    close() {
      if (closing) return closing;
      closing = (async () => {
        clearInterval(pingTimer);
        for (const [ev, fn] of busHandlers) bus.off(ev, fn);
        for (const c of clients) {
          try {
            c.end();
          } catch {}
        }
        clients.clear();
        for (const m of [notify, history, camera, control, printer, files, internal]) {
          if (m && typeof m.stop === 'function') {
            try {
              await withTimeout(m.stop(), 5000);
            } catch {}
          }
        }
        await new Promise(resolve => {
          server.close(() => resolve());
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        });
      })();
      return closing;
    },
  };
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

// ---------------------------------------------------------------------------
// Command line: vibe.mjs ui ...
// ---------------------------------------------------------------------------

function parsePort(v) {
  if (v === true) throw new Error('Give a port number after --port, e.g. --port 7420.');
  const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`"${v}" isn't a port number. Use --port 7420.`);
  return n;
}

function miniParse(argv) {
  const res = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) res._.push(a);
    else if (a.includes('=')) res.flags[a.slice(2, a.indexOf('='))] = a.slice(a.indexOf('=') + 1);
    else if (a === '--port' && i + 1 < argv.length) res.flags.port = argv[++i];
    else res.flags[a.slice(2)] = true;
  }
  return res;
}

async function serviceCli(sub, flags) {
  const ctx = await createContext({});
  const imported = await importModule('service');
  if (imported.error) throw new Error(`${MODULE_LABELS.service} isn't available: ${imported.error}`);
  const svc = imported.mod;
  if (sub === 'install') {
    const port = flags.port !== undefined ? parsePort(flags.port) : ctx.settings.get().port;
    const r = (await svc.installService(ctx, { lan: !!flags.lan, port, requireToken: !!flags['require-token'], dryRun: !!flags['dry-run'] })) || {};
    console.log(r.message || (r.ok ? 'The dashboard now runs in the background.' : 'The background service was not installed.'));
    if (!r.ok) process.exitCode = 1;
    return r;
  }
  if (sub === 'uninstall') {
    const r = (await svc.uninstallService(ctx, { dryRun: !!flags['dry-run'] })) || {};
    console.log(r.message || (r.ok ? 'The background service is removed.' : 'The background service was not removed.'));
    if (!r.ok) process.exitCode = 1;
    return r;
  }
  if (sub === 'status' || sub === undefined) {
    const s = (await svc.serviceStatus(ctx)) || {};
    if (flags.json) console.log(JSON.stringify(s, null, 2));
    else if (!s.supported) console.log('Running the dashboard in the background is not supported on this system.');
    else console.log(`${s.installed ? 'Installed' : 'Not installed'}${s.installed ? (s.running ? ', running' : ', not running') : ''}${s.file ? ` (${s.file})` : ''}`);
    return s;
  }
  throw new Error(`unknown service command "${sub}". Use: ui service install [--lan] [--port N] [--require-token] | uninstall | status`);
}

/** `ui link`: the sign-in links with the current key (what Me → Open on your phone shows). */
async function linkCli(flags) {
  const ctx = await createContext({ quiet: true });
  fs.mkdirSync(ctx.dirs.ui, { recursive: true, mode: 0o700 });
  const token = loadOrCreateToken(ctx.vibe, ctx.files.auth);
  const port = flags.port !== undefined ? parsePort(flags.port) : ctx.settings.get().port;
  console.log(`This computer: http://127.0.0.1:${port}/?k=${encodeURIComponent(token)}`);
  const phones = phoneUrls(port, token);
  if (phones.length) console.log(`Phones on the same network (when the dashboard runs with --lan): ${phones.join('  ')}`);
  console.log('Each link signs a device in: keep them private. Use --port N if the dashboard runs on another port.');
}

/** Entry point for `vibe.mjs ui`; `args` is vibe.mjs's parseArgs() result (or an argv array). */
export async function cli(args) {
  const a = Array.isArray(args) ? miniParse(args) : args || { _: [], flags: {} };
  const rest = a._[0] === 'ui' ? a._.slice(1) : a._.slice();
  const f = a.flags || {};
  if (rest[0] === 'service') return serviceCli(rest[1], f);
  if (rest[0] === 'rotate-token') {
    const vibe = await import(pathToFileURL(VIBE_FILE).href);
    const file = path.join(vibe.vibeHome(), 'ui', 'auth.json');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    rotateToken(vibe, file);
    console.log('New sign-in key saved. Every phone and browser signed in with the old link is signed out, and their open live views close.');
    console.log('A running dashboard picks it up within a few seconds. For the new link, open Me → Open on your phone on this computer, or run: node vibe.mjs ui link');
    console.log('A home-screen icon on a phone shows a box: paste the new link there.');
    return;
  }
  if (rest[0] === 'link') return linkCli(f);
  if (rest.length && rest[0] !== 'start') throw new Error(`unknown ui option "${rest[0]}". Use: ui [--lan] [--port N] [--no-open] [--require-token] | ui link | ui rotate-token | ui service install|uninstall|status`);
  const serve = !!f.serve;
  const requireToken = !!f['require-token'];
  const port = f.port !== undefined ? parsePort(f.port) : undefined;
  const srv = await startServer({ port, lan: !!f.lan, open: !serve && !f['no-open'], quiet: false, requireToken });
  const { vibe } = srv.ctx;

  console.log(`Vibe Engineering dashboard: ${srv.url}`);
  if (requireToken) {
    console.log('Every device needs the private link, this computer included (--require-token).');
    if (serve) console.log('To see the links, run: node vibe.mjs ui link');
    else console.log(`On this computer, open: ${srv.localLink}`);
  }
  if (f.lan) {
    const urls = phoneUrls(srv.port, null);
    if (!urls.length) console.log('No network address found for phones: is this computer on Wi-Fi or Ethernet?');
    else if (serve) {
      console.log(`On your phone (same network): ${urls.join('  ')}`);
      console.log('Open the dashboard on this computer, then Me → Open on your phone, for the sign-in link and QR code.');
    } else {
      console.log('On your phone (same network), open one of these links or scan the QR code:');
      for (const u of srv.urls) console.log(`  ${u}`);
      if (srv.modules.qr && typeof srv.modules.qr.qrTerminal === 'function' && srv.urls[0]) {
        try {
          console.log(srv.modules.qr.qrTerminal(srv.urls[0]));
        } catch {}
      }
      console.log('The link signs the phone in; keep it private.');
    }
  } else if (!serve && !requireToken) console.log('Only this computer can open it. For your phone, run: node vibe.mjs ui --lan');
  const e = srv.ctx.printerEnv;
  if (!(e && e.PRINTER_HOST && e.BAMBU_SERIAL && e.BAMBU_TOKEN)) console.log('No printer is set up yet, so the dashboard shows no printer. Run: node vibe.mjs configure');
  else if (!vibe.exists(path.join(vibe.paths().runtime, 'node_modules', 'mqtt'))) console.log('The printer connection needs the runtime packages. Run: node vibe.mjs install');
  if (!serve) console.log('Press Ctrl-C to stop.');

  let stopping = false;
  const shutdown = async signal => {
    if (stopping) return;
    stopping = true;
    srv.ctx.log(`stopping (${signal})`);
    const force = setTimeout(() => process.exit(0), 8000);
    force.unref();
    try {
      await srv.close();
    } catch {}
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', err => srv.ctx.log(`unexpected error: ${err && err.message ? err.message : err}`));
  return srv;
}
