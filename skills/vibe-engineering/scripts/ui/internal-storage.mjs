// Printer internal storage (EXPERIMENTAL, read-only).
//
// Newer Bambu Lab printers (X2D, H2D, ...) keep their own time-lapses and print files in internal
// storage that FTPS can't reach. Bambu Studio browses it through its optional media plug-in
// (libBambuSource), which tunnels small JSON requests to the printer on port 6000. This module drives
// a tiny helper (native/vibe-printer-files.cpp) that loads that plug-in, compiles the helper on demand,
// runs it one request at a time, and caches what it learns. It only lists, previews and downloads:
// the helper has no delete, upload, rename or print requests at all.
//
// Settings reach the helper through environment variables, never argv, and the access code never
// leaves the server.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HELPER_SOURCE = path.join(HERE, 'native', 'vibe-printer-files.cpp');
export const HELPER_NAME = 'vibe-printer-files';
export const STORAGE = 'internal';

const LIST_TTL_MS = 30_000;          // listings are reused for 30 s
const OK_TTL_MS = 5 * 60_000;        // a good connection check is trusted for 5 min
const FAIL_TTL_MS = 60_000;          // a failed one is retried after a minute
const THUMB_RETRY_MS = 10 * 60_000;  // a missing thumbnail is not asked for again for 10 min
const BUSY_RETRY_MS = 60_000;        // a member the printer was too busy for is asked for again after a minute
const INFO_RETRY_MS = 2 * 60_000;    // slice info that failed for a passing reason is retried after 2 min
const INFO_VERSION = '.v2';          // cached slice info from before filaments carried their product code is read again
const NO_COMPILER_RETRY_MS = 15_000; // "install a compiler, then reload" has to work without a restart
const MAX_THUMB_BYTES = 8 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024;
// Members per helper run. The helper refuses more than 200, and short runs let a download or a listing
// use the helper in between instead of waiting behind a whole library of thumbnails.
export const BATCH_SIZE = 30;
const DEMAND_WAIT_MS = 100;          // thumbnails the page asks for within this window share one run

// Printer answers for a member that won't change until the file does: no such file, bad name, empty or
// no thumbnail, failed check, unsupported type. Anything else (busy, timed out, cancelled) is retried.
const PERMANENT_MEMBER_CODES = new Set([10, 11, 12, 15, 16]);

const VIDEO_RE = /\.(mp4|avi|mov)$/i;
const PRINT_RE = /\.(3mf|gcode)$/i;

// Helper exit codes (see the .cpp).
const EXIT = { usage: 2, noPlugin: 3, connect: 4, refused: 5, timeout: 6, io: 7 };

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)
// ---------------------------------------------------------------------------

/** Where Bambu Studio keeps its media plug-in on this platform. */
export function pluginCandidates({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'darwin') {
    return [
      path.join(home, 'Library', 'Application Support', 'BambuStudio', 'plugins', 'libBambuSource.dylib'),
      '/Applications/BambuStudio.app/Contents/MacOS/libBambuSource.dylib',
    ];
  }
  if (platform === 'linux') {
    const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
    return [
      path.join(xdg, 'BambuStudio', 'plugins', 'libBambuSource.so'),
      path.join(home, '.var', 'app', 'com.bambulab.BambuStudio', 'config', 'BambuStudio', 'plugins', 'libBambuSource.so'),
    ];
  }
  return [];
}

/** Splits the helper's stdout into JSON events; `fatal` is the error that ended the run, if any. */
export function parseHelperOutput(text) {
  const events = [];
  for (const line of String(text || '').split('\n')) {
    const s = line.trim();
    if (!s.startsWith('{')) continue; // the plug-in sometimes prints its own debug lines
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object') events.push(obj);
    } catch {
      // ignore a half-written line
    }
  }
  const fatal = events.find((e) => e.ok === false && typeof e.stage === 'string') || null;
  return { events, fatal };
}

/** "Bracket.gcode.3mf" -> "Bracket"; "video_x.mp4" -> "video_x". */
export function displayName(name) {
  return String(name || '')
    .replace(/\.gcode\.3mf$/i, '')
    .replace(/\.(3mf|gcode|mp4|avi|mov)$/i, '')
    .trim();
}

/** A path the helper may be asked about: absolute, single line, no member separator, no "..". */
export function isRemotePath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.length > 1024) return false;
  if (/[\0\r\n#]/.test(p)) return false;
  return !p.split('/').some((seg) => seg === '..' || seg === '.');
}

/** Turns the printer's file_lists entries into items, newest first. */
export function normalizeListing(kind, files) {
  const re = kind === 'timelapse' ? VIDEO_RE : PRINT_RE;
  const items = [];
  for (const f of Array.isArray(files) ? files : []) {
    if (!f || typeof f !== 'object') continue;
    const name = typeof f.name === 'string' ? f.name : '';
    const p = typeof f.path === 'string' ? f.path : '';
    if (!name || !isRemotePath(p) || !re.test(name)) continue;
    const time = Number(f.time);
    const item = {
      name,
      path: p,
      kind,
      title: (typeof f.model_name === 'string' && f.model_name.trim()) || displayName(name),
      size: Number(f.size) > 0 ? Number(f.size) : 0,
      mtime: time > 0 ? new Date(time * 1000).toISOString() : null,
    };
    const ms = Number(f.duration_ms);
    if (kind === 'timelapse' && ms > 0) {
      item.durationMs = ms;
      item.durationSec = Math.floor(ms / 1000); // Bambu Handy shows 9584 ms as "9s"
    }
    items.push(item);
  }
  items.sort((a, b) => (b.mtime || '').localeCompare(a.mtime || '') || a.name.localeCompare(b.name));
  return items;
}

function xmlDecode(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

function xmlAttrs(text) {
  const attrs = {};
  for (const m of String(text).matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) attrs[m[1]] = xmlDecode(m[2]);
  return attrs;
}

/** Reads Metadata/slice_info.config: per-plate print time (s), weight (g) and filaments. */
export function parseSliceInfo(xml) {
  const plates = [];
  let n = 0;
  for (const m of String(xml || '').matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
    n += 1;
    const meta = {};
    for (const md of m[1].matchAll(/<metadata\b([^>]*?)\/?>/g)) {
      const a = xmlAttrs(md[1]);
      if (a.key) meta[a.key] = a.value ?? '';
    }
    const filaments = [];
    for (const fm of m[1].matchAll(/<filament\b([^>]*?)\/?>/g)) {
      const a = xmlAttrs(fm[1]);
      filaments.push({ id: Number(a.id) || filaments.length + 1, type: a.type || null, color: /^#[0-9a-f]{6}/i.test(a.color || '') ? a.color.slice(0, 7).toUpperCase() : null, sku: a.tray_info_idx || null, usedG: Number(a.used_g) || 0 });
    }
    plates.push({
      index: Number(meta.index) || n,
      printTimeSec: Math.round(Number(meta.prediction) || 0),
      weightG: Math.round((Number(meta.weight) || 0) * 100) / 100,
      filaments,
    });
  }
  if (!plates.length) return null;
  return {
    plates,
    printTimeSec: plates.reduce((t, p) => t + p.printTimeSec, 0),
    weightG: Math.round(plates.reduce((t, p) => t + p.weightG, 0) * 100) / 100,
  };
}

/** The member that holds a file's preview: "#thumbnail" for videos, the plate PNG inside a 3MF. */
export function thumbMember(p, plateIndex = 1) {
  if (VIDEO_RE.test(p)) return `${p}#thumbnail`;
  if (/\.3mf$/i.test(p)) return `${p}#Metadata/plate_${Number(plateIndex) > 0 ? Number(plateIndex) : 1}.png`;
  return null;
}

/** 'image/jpeg', 'image/png' or null, from the first bytes. */
export function imageType(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  return null;
}

/** True when a failed member answer (a helper "subfile" event) will be the same next time. */
export function permanentMemberError(ev) {
  if (!ev || ev.ok === true) return false;
  if (PERMANENT_MEMBER_CODES.has(Number(ev.code))) return true;
  // The helper reports "too large" without a printer code.
  return ev.code === undefined && /larger than allowed/i.test(String(ev.error || ''));
}

/** Splits a list into runs of at most `size`. */
export function chunks(list, size = BATCH_SIZE) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** A stable cache key for a remote file version. */
export function cacheKey(p, size = 0, mtime = '') {
  return crypto.createHash('sha1').update(`${p}|${size}|${mtime}`).digest('hex');
}

function sentence(s) {
  const t = String(s || '').trim();
  if (!t) return '';
  const c = t[0].toUpperCase() + t.slice(1);
  return /[.!?]$/.test(c) ? c : `${c}.`;
}

/** A plain reason for a failed helper run ({code, fatal}). */
export function reasonFor({ code = null, fatal = null, signal = null } = {}) {
  const msg = fatal && typeof fatal.error === 'string' ? fatal.error : '';
  if (code === EXIT.noPlugin) return sentence(msg || "Bambu Studio's media plug-in couldn't be loaded");
  if (code === EXIT.connect) return sentence(`The printer didn't accept the file browser connection${msg ? `: ${msg}` : ''}`);
  if (code === EXIT.refused) return sentence(msg ? `The printer said ${msg}` : 'The printer refused the request');
  if (code === EXIT.timeout) return sentence(msg ? `The printer didn't answer in time (${msg})` : "The printer didn't answer in time");
  if (code === EXIT.io) return sentence(msg || 'The file could not be saved');
  if (msg) return sentence(msg);
  if (signal) return 'The printer storage helper was stopped before it finished.';
  return 'The printer storage helper failed without saying why.';
}

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

/**
 * createInternalStorage(ctx, opts?) -> { available, list, thumbnail, download, info, status, pending, stop }
 * opts (tests): { platform, home, pluginPath, source, binDir, cacheDir, compiler, run(args, {timeoutMs, onEvent}) }
 */
export function createInternalStorage(ctx = {}, opts = {}) {
  const vibe = ctx.vibe || {};
  const platform = opts.platform || process.platform;
  const home = opts.home || (typeof vibe.homeDir === 'function' ? vibe.homeDir() : os.homedir());
  const uiDir = ctx.dirs?.ui || path.join(home, '.vibe-engineering', 'ui');
  const binDir = opts.binDir || ctx.dirs?.bin || path.join(uiDir, 'bin');
  const cacheDir = opts.cacheDir || path.join(ctx.dirs?.cache || path.join(uiDir, 'cache'), 'internal');
  const source = opts.source || HELPER_SOURCE;
  const helperBin = path.join(binDir, HELPER_NAME);
  const log = (msg) => {
    try {
      ctx.log?.(`internal storage: ${redact(msg)}`);
    } catch {
      // logging must never break a request
    }
  };

  let queue = Promise.resolve();
  let current = null; // running child process
  let status = null; // {ok, reason, at, ttl}
  let checking = null;
  let building = null;
  let buildFailure = null; // {sourceMtime, reason, until?}
  const lists = new Map(); // kind -> {at, items}
  const listing = new Map(); // kind -> in-flight promise
  const known = new Map(); // remote path -> item (from the latest listings)
  const infoMem = new Map(); // cache key -> info | {error} | {error, retryAt}
  const infoBusy = new Map(); // remote path -> the slice-info run that is fetching it
  let infoFill = null; // background slice-info run for the rest of the model listing
  const pendingThumbs = new Map(); // remote path -> Promise<Buffer|null>
  const thumbMisses = new Map(); // remote path -> time of the last miss
  const wantedThumbs = new Map(); // remote path -> {item, promise, resolve}, waiting for the next demand run
  let wantTimer = null;
  let envKey = null;

  // ctx.printerEnv is read on every use: `vibe.mjs configure` can change it while the server runs.
  function printerEnv() {
    const env = ('printerEnv' in ctx ? ctx.printerEnv : typeof vibe.readPrinterEnv === 'function' ? vibe.readPrinterEnv() : null) || {};
    return { host: env.PRINTER_HOST || '', code: env.BAMBU_TOKEN || '', serial: env.BAMBU_SERIAL || '' };
  }

  /** Forgets what was learnt from another printer (or none) when printer.env changes. */
  function syncEnv() {
    const env = printerEnv();
    const key = `${env.host}\n${env.code}\n${env.serial}`;
    if (envKey !== null && key !== envKey) {
      status = null;
      lists.clear();
      known.clear();
      thumbMisses.clear();
    }
    envKey = key;
  }

  function redact(text) {
    let out = String(text ?? '');
    const env = (() => {
      try {
        return printerEnv();
      } catch {
        return {};
      }
    })();
    for (const v of [env.code, env.host, env.serial]) if (v && v.length >= 4) out = out.split(v).join('***');
    if (home && home.length > 1) out = out.split(home).join('~');
    return out;
  }

  function pluginPath() {
    if (opts.pluginPath) return fs.existsSync(opts.pluginPath) ? opts.pluginPath : null;
    return pluginCandidates({ platform, home }).find((p) => fs.existsSync(p)) || null;
  }

  function setStatus(s) {
    const ttl = s.ok ? OK_TTL_MS : Number(s.retryMs) > 0 ? Number(s.retryMs) : FAIL_TTL_MS;
    status = { ok: !!s.ok, reason: s.ok ? '' : String(s.reason || 'Printer storage is unavailable.'), at: Date.now(), ttl };
    return { ok: status.ok, reason: status.reason };
  }

  /** Checks that need no printer connection. */
  function preflight() {
    if (platform !== 'darwin' && platform !== 'linux') return { ok: false, reason: "Browsing the printer's own storage needs macOS or Linux." };
    const env = printerEnv();
    if (!env.host || !env.code) return { ok: false, reason: "The printer isn't set up yet. Run `vibe.mjs configure` first." };
    if (!fs.existsSync(source)) return { ok: false, reason: "The printer storage helper's source file is missing from the skill." };
    if (!opts.run && !pluginPath()) {
      return {
        ok: false,
        reason:
          "Bambu Studio's media plug-in wasn't found. Install Bambu Studio, open it once and let it download its network plug-in, then try again.",
      };
    }
    return { ok: true, reason: '' };
  }

  // ---- helper build ----------------------------------------------------------

  function findCompiler() {
    if (opts.compiler) return opts.compiler;
    if (platform === 'darwin') {
      // /usr/bin/clang++ exists even without the developer tools and would pop up an installer.
      const sel = spawnSync('xcode-select', ['-p'], { encoding: 'utf8', timeout: 10000 });
      if (sel.status !== 0) return null;
    }
    const dirs = typeof vibe.extraBinDirs === 'function' ? vibe.extraBinDirs() : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'];
    for (const cmd of ['clang++', 'c++', 'g++']) {
      const found = typeof vibe.which === 'function' ? vibe.which(cmd, dirs) : null;
      if (found) return found;
      for (const d of dirs) {
        const p = path.join(d, cmd);
        if (fs.existsSync(p)) return p;
      }
    }
    return null;
  }

  async function ensureHelper() {
    if (opts.run) return { ok: true };
    let srcStat;
    try {
      srcStat = fs.statSync(source);
    } catch {
      return { ok: false, reason: "The printer storage helper's source file is missing from the skill." };
    }
    try {
      if (fs.statSync(helperBin).mtimeMs >= srcStat.mtimeMs) return { ok: true };
    } catch {
      // not built yet
    }
    // A compile error stays until the source changes; a missing compiler is looked for again shortly,
    // because the message asks the user to install one and reload.
    if (buildFailure && buildFailure.sourceMtime === srcStat.mtimeMs && !(buildFailure.until && Date.now() >= buildFailure.until)) {
      return { ok: false, reason: buildFailure.reason, retryMs: buildFailure.until ? buildFailure.until - Date.now() : undefined };
    }
    if (building) return building;
    building = (async () => {
      const compiler = findCompiler();
      if (!compiler) {
        const reason =
          platform === 'darwin'
            ? "A C++ compiler is needed to build the small printer storage helper. Run `xcode-select --install`, then reload."
            : 'A C++ compiler is needed to build the small printer storage helper. Install clang++ or g++, then reload.';
        buildFailure = { sourceMtime: srcStat.mtimeMs, reason, until: Date.now() + NO_COMPILER_RETRY_MS };
        return { ok: false, reason, retryMs: NO_COMPILER_RETRY_MS };
      }
      fs.mkdirSync(binDir, { recursive: true });
      const tmp = `${helperBin}.build-${process.pid}`;
      const args = ['-std=c++17', '-O2', '-o', tmp, source, ...(platform === 'linux' ? ['-ldl', '-pthread'] : [])];
      const r = await new Promise((resolve) => {
        let errText = '';
        const child = spawn(compiler, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
        child.stderr.on('data', (d) => {
          errText = (errText + d).slice(-4000);
        });
        child.on('error', (e) => {
          clearTimeout(timer);
          resolve({ code: -1, errText: e.message });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code, errText });
        });
      });
      if (r.code !== 0) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // nothing to clean
        }
        const last = redact(r.errText).trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300);
        const reason = sentence(`The printer storage helper didn't build${last ? `: ${last}` : ''}`);
        buildFailure = { sourceMtime: srcStat.mtimeMs, reason };
        log(reason);
        return { ok: false, reason };
      }
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, helperBin);
      buildFailure = null;
      log('built the helper');
      return { ok: true };
    })().finally(() => {
      building = null;
    });
    return building;
  }

  // ---- running the helper (one at a time) ---------------------------------------

  function enqueue(fn) {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  }

  function spawnHelper(args, { timeoutMs, onEvent }) {
    const env = printerEnv();
    const childEnv = {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: home,
      TMPDIR: process.env.TMPDIR || os.tmpdir(),
      LANG: 'C',
      VIBE_PF_HOST: env.host,
      VIBE_PF_CODE: env.code,
      VIBE_PF_TIMEOUT_MS: String(timeoutMs),
    };
    if (env.serial) childEnv.VIBE_PF_SERIAL = env.serial;
    const plug = pluginPath();
    if (plug) childEnv.VIBE_PF_LIB = plug;
    return new Promise((resolve) => {
      let out = '';
      let pending = '';
      let errText = '';
      const child = spawn(helperBin, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      current = child;
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs + 10_000);
      child.stdout.on('data', (d) => {
        out += d;
        if (!onEvent) return;
        pending += d;
        let nl;
        while ((nl = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          const ev = parseHelperOutput(line).events[0];
          if (ev) {
            try {
              onEvent(ev);
            } catch {
              // a listener error must not break the run
            }
          }
        }
      });
      child.stderr.on('data', (d) => {
        errText = (errText + d).slice(-4000);
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        current = null;
        resolve({ code: null, signal: null, stdout: out, stderr: e.message });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (current === child) current = null;
        resolve({ code, signal, stdout: out, stderr: errText });
      });
    });
  }

  /** Runs the helper with `args`; resolves {ok, events, reason, code}. Never rejects. */
  function run(args, { timeoutMs = 30_000, onEvent } = {}) {
    return enqueue(async () => {
      const built = await ensureHelper();
      if (!built.ok) return { ok: false, events: [], reason: built.reason, code: null };
      const raw = opts.run ? await opts.run(args, { timeoutMs, onEvent }) : await spawnHelper(args, { timeoutMs, onEvent });
      const { events, fatal } = parseHelperOutput(raw.stdout);
      const ok = raw.code === 0 && !fatal;
      const result = { ok, events, code: raw.code, printerCode: fatal?.code ?? null, reason: ok ? '' : redact(reasonFor({ code: raw.code, fatal, signal: raw.signal })) };
      if (!ok) log(`${args[0]} failed: ${result.reason}${raw.stderr ? ` | ${redact(raw.stderr).trim().split('\n').slice(-3).join(' | ').slice(0, 400)}` : ''}`);
      return result;
    });
  }

  // ---- public API ---------------------------------------------------------------

  async function available({ fresh = false } = {}) {
    syncEnv();
    const pre = preflight();
    if (!pre.ok) return setStatus(pre);
    if (!fresh && status && Date.now() - status.at < status.ttl) return { ok: status.ok, reason: status.reason };
    if (checking) return checking;
    checking = (async () => {
      const built = await ensureHelper();
      if (!built.ok) return setStatus(built);
      const r = await run(['--check'], { timeoutMs: 20_000 });
      return setStatus(r.ok ? { ok: true } : { ok: false, reason: r.reason });
    })().finally(() => {
      checking = null;
    });
    return checking;
  }

  function cachedInfo(item) {
    const key = cacheKey(item.path, item.size, item.mtime);
    if (infoMem.has(key)) {
      const v = infoMem.get(key);
      if (!(v && v.retryAt && Date.now() >= v.retryAt)) return v;
      infoMem.delete(key); // a passing failure has expired: ask again
    }
    try {
      const v = JSON.parse(fs.readFileSync(path.join(cacheDir, 'info', `${key}${INFO_VERSION}.json`), 'utf8'));
      infoMem.set(key, v);
      return v;
    } catch {
      return undefined;
    }
  }

  function storeInfo(item, value) {
    const key = cacheKey(item.path, item.size, item.mtime);
    infoMem.set(key, value);
    try {
      fs.mkdirSync(path.join(cacheDir, 'info'), { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'info', `${key}${INFO_VERSION}.json`), JSON.stringify(value));
    } catch {
      // the memory copy still works
    }
  }

  function withInfo(item) {
    const info = cachedInfo(item);
    if (!info || info.error) return item;
    return { ...item, printTimeSec: info.printTimeSec, weightG: info.weightG, plates: info.plates };
  }

  function tmpDir() {
    const d = path.join(cacheDir, 'tmp');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  function unlinkQuiet(file) {
    try {
      fs.unlinkSync(file);
    } catch {
      // nothing there
    }
  }

  /** One helper run for at most BATCH_SIZE members -> {ok, reason, results: Map(member -> {ok, permanent})} */
  async function fetchRun(entries, maxBytes) {
    const results = new Map();
    const batchFile = path.join(tmpDir(), `batch-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
    fs.writeFileSync(batchFile, JSON.stringify(entries.map(({ member, out }) => ({ member, out }))));
    try {
      const r = await run(['--batch', batchFile, '--storage', STORAGE, '--max-bytes', String(maxBytes)], {
        timeoutMs: Math.min(180_000, 20_000 + entries.length * 5_000),
      });
      for (const ev of r.events) {
        if (ev.event === 'subfile' && typeof ev.member === 'string') results.set(ev.member, { ok: ev.ok === true, permanent: permanentMemberError(ev) });
      }
      return { ok: r.ok, reason: r.reason, results };
    } finally {
      unlinkQuiet(batchFile);
    }
  }

  /**
   * Fetches members BATCH_SIZE at a time, one helper run after another, so other requests get the
   * helper in between. entries: [{member, out}] -> Map(member -> {ok, permanent}). onRun(results) is
   * called after each run. A failed run (printer busy or offline) stops the rest: they are asked for
   * again later. Throws only when nothing was answered at all.
   */
  async function fetchMembers(entries, maxBytes, { onRun } = {}) {
    const results = new Map();
    for (const part of chunks(entries, BATCH_SIZE)) {
      const r = await fetchRun(part, maxBytes);
      for (const [member, res] of r.results) results.set(member, res);
      if (r.results.size) onRun?.(r.results);
      if (!r.ok) {
        if (!results.size) throw new Error(r.reason);
        break;
      }
    }
    return results;
  }

  function needsInfo(it) {
    return /\.3mf$/i.test(it.path) && !infoBusy.has(it.path) && cachedInfo(it) === undefined;
  }

  /** Reads slice info (print time, grams, plates) for print files that aren't cached yet. */
  async function fillModelInfo(items, { onProgress } = {}) {
    const missing = items.filter(needsInfo);
    if (!missing.length) return;
    const dir = tmpDir();
    const entries = missing.map((it) => ({ item: it, member: `${it.path}#Metadata/slice_info.config`, out: path.join(dir, `${cacheKey(it.path, it.size, it.mtime)}.xml`) }));
    const byMember = new Map(entries.map((e) => [e.member, e]));
    const job = fetchMembers(entries, 1024 * 1024, {
      onRun: (results) => {
        for (const [member, res] of results) {
          const e = byMember.get(member);
          if (!e) continue;
          let info = null;
          if (res.ok) {
            try {
              info = parseSliceInfo(fs.readFileSync(e.out, 'utf8'));
            } catch {
              info = null;
            }
          }
          if (info) storeInfo(e.item, info);
          // No slice info in this file version (or none readable): remember that, on disk too.
          else if (res.ok || res.permanent) storeInfo(e.item, { error: true });
          // Busy, timed out, cancelled: only in memory, and only for a while.
          else infoMem.set(cacheKey(e.item.path, e.item.size, e.item.mtime), { error: true, retryAt: Date.now() + INFO_RETRY_MS });
          unlinkQuiet(e.out);
        }
        onProgress?.();
      },
    });
    for (const e of entries) infoBusy.set(e.item.path, job);
    try {
      await job;
    } finally {
      for (const e of entries) if (infoBusy.get(e.item.path) === job) infoBusy.delete(e.item.path);
    }
  }

  /** Slice info for the rest of the model listing, in the background; the cached listing fills in as it goes. */
  function fillInfoInBackground() {
    if (infoFill) return;
    const listed = lists.get('model')?.items || [];
    if (!listed.some(needsInfo)) return;
    const refresh = () => {
      const c = lists.get('model');
      if (c) c.items = c.items.map(withInfo);
    };
    infoFill = fillModelInfo(listed, { onProgress: refresh })
      .catch((e) => log(`slice info: ${e.message}`))
      .finally(() => {
        infoFill = null;
        refresh();
      });
  }

  function thumbFile(item) {
    return path.join(cacheDir, 'thumbs', `${cacheKey(item.path, item.size, item.mtime)}.img`);
  }

  function readThumb(item) {
    try {
      const buf = fs.readFileSync(thumbFile(item));
      return imageType(buf) ? buf : null;
    } catch {
      return null;
    }
  }

  function needsThumb(it) {
    if (pendingThumbs.has(it.path) || !thumbMember(it.path)) return false;
    const miss = thumbMisses.get(it.path);
    if (miss && Date.now() - miss < THUMB_RETRY_MS) return false;
    try {
      return !(fs.statSync(thumbFile(it)).size > 0);
    } catch {
      return true;
    }
  }

  /** Fetches the thumbnails of `items`, BATCH_SIZE per run; each path gets a pending promise. */
  function fetchThumbs(items) {
    const todo = items.filter(needsThumb);
    if (!todo.length) return;
    const dir = tmpDir();
    const entries = todo.map((it) => {
      const info = cachedInfo(it);
      const plate = info && !info.error && info.plates?.[0]?.index ? info.plates[0].index : 1;
      const e = { item: it, member: thumbMember(it.path, plate), out: path.join(dir, `${cacheKey(it.path, it.size, it.mtime)}.thumb`), done: false };
      const p = new Promise((resolve) => (e.resolve = resolve)).finally(() => {
        if (pendingThumbs.get(it.path) === p) pendingThumbs.delete(it.path);
      });
      pendingThumbs.set(it.path, p);
      return e;
    });
    const byMember = new Map(entries.map((e) => [e.member, e]));
    const finish = (e, buf, missAt) => {
      if (e.done) return;
      e.done = true;
      if (!buf) thumbMisses.set(e.item.path, missAt);
      e.resolve(buf);
    };
    // A busy or offline printer: try again in a minute, not in ten.
    const soon = () => Date.now() - THUMB_RETRY_MS + BUSY_RETRY_MS;
    fetchMembers(entries, MAX_THUMB_BYTES, {
      onRun: (results) => {
        for (const [member, res] of results) {
          const e = byMember.get(member);
          if (!e) continue;
          let buf = null;
          if (res.ok) {
            try {
              buf = fs.readFileSync(e.out);
              if (!imageType(buf)) buf = null;
            } catch {
              buf = null;
            }
          }
          if (buf) {
            try {
              fs.mkdirSync(path.dirname(thumbFile(e.item)), { recursive: true });
              fs.renameSync(e.out, thumbFile(e.item));
            } catch {
              // still return the bytes
            }
          } else unlinkQuiet(e.out);
          finish(e, buf, res.ok || res.permanent ? Date.now() : soon());
        }
      },
    })
      .catch((err) => log(`thumbnails: ${err.message}`))
      .finally(() => {
        for (const e of entries) finish(e, null, soon()); // never answered: the run was cut short
      });
  }

  /** The next items in the listing after the ones the page asked for: it shows them when scrolling. */
  function readAhead(asked) {
    const room = BATCH_SIZE - asked.length;
    if (room <= 0) return [];
    const seen = new Set(asked.map((it) => it.path));
    const extra = [];
    for (const kind of ['timelapse', 'model']) {
      const listed = lists.get(kind)?.items || [];
      let last = -1;
      listed.forEach((it, i) => {
        if (seen.has(it.path)) last = i;
      });
      for (let i = last + 1; last >= 0 && i < listed.length && extra.length < room; i++) {
        if (seen.has(listed[i].path) || !needsThumb(listed[i])) continue;
        seen.add(listed[i].path);
        extra.push(listed[i]);
      }
    }
    return extra;
  }

  /** Thumbnails the page asks for (it loads them lazily as it scrolls) are gathered into one run. */
  function wantThumb(item) {
    let w = wantedThumbs.get(item.path);
    if (!w) {
      w = { item };
      w.promise = new Promise((resolve) => (w.resolve = resolve));
      wantedThumbs.set(item.path, w);
    }
    if (!wantTimer) {
      wantTimer = setTimeout(() => {
        wantTimer = null;
        const waiting = [...wantedThumbs.values()];
        wantedThumbs.clear();
        const asked = waiting.map((x) => x.item);
        fetchThumbs([...asked, ...readAhead(asked)]);
        for (const x of waiting) x.resolve(pendingThumbs.get(x.item.path) || readThumb(x.item));
      }, DEMAND_WAIT_MS);
    }
    return w.promise;
  }

  async function list(kind) {
    if (kind !== 'timelapse' && kind !== 'model') throw new Error('kind must be timelapse or model');
    syncEnv();
    const cached = lists.get(kind);
    if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.items;
    if (listing.has(kind)) return listing.get(kind);
    const promise = (async () => {
      const pre = preflight();
      if (!pre.ok) {
        setStatus(pre);
        throw new Error(pre.reason);
      }
      const r = await run(['--list', kind, '--storage', STORAGE], { timeoutMs: 30_000 });
      if (!r.ok) {
        // 17: storage unavailable, 18: firmware too old, 16: type unsupported -> the printer can't do this.
        if ([16, 17, 18].includes(r.printerCode)) setStatus({ ok: false, reason: "This printer doesn't offer its internal storage over the network (or its firmware is too old)." });
        else if (r.code !== EXIT.refused) setStatus({ ok: false, reason: r.reason });
        throw new Error(r.reason);
      }
      setStatus({ ok: true });
      const ev = r.events.find((e) => e.event === 'list');
      let items = normalizeListing(kind, ev?.files);
      for (const it of items) known.set(it.path, it);
      let infoFailed = false;
      if (kind === 'model') {
        // The newest files get their print time before the listing answers; the rest fill in afterwards.
        try {
          await fillModelInfo(items.slice(0, BATCH_SIZE));
        } catch (e) {
          infoFailed = true; // busy or offline: the next listing tries again
          log(`slice info: ${e.message}`);
        }
        items = items.map(withInfo);
      }
      lists.set(kind, { at: Date.now(), items });
      // The first screenful of thumbnails in the background; the page asks for the rest as it scrolls.
      fetchThumbs(items.slice(0, BATCH_SIZE));
      if (kind === 'model' && !infoFailed) fillInfoInBackground();
      return items;
    })().finally(() => {
      listing.delete(kind);
    });
    listing.set(kind, promise);
    return promise;
  }

  /** The listed item for `p`, refreshing the listings once when it isn't known yet. */
  async function lookup(p) {
    if (!isRemotePath(p)) return null;
    if (known.has(p)) return known.get(p);
    const kind = VIDEO_RE.test(p) ? 'timelapse' : PRINT_RE.test(p) ? 'model' : null;
    if (!kind) return null;
    try {
      await list(kind);
    } catch {
      return null;
    }
    return known.get(p) || null;
  }

  async function thumbnail(p) {
    const item = await lookup(p);
    if (!item) return null;
    const hit = readThumb(item);
    if (hit) return hit;
    if (pendingThumbs.has(item.path)) return pendingThumbs.get(item.path);
    return needsThumb(item) ? wantThumb(item) : null;
  }

  async function info(p) {
    const item = await lookup(p);
    if (!item || !/\.3mf$/i.test(item.path)) return null;
    if (infoBusy.has(item.path)) await infoBusy.get(item.path).catch(() => {});
    else if (cachedInfo(item) === undefined) {
      try {
        await fillModelInfo([item]);
      } catch (e) {
        log(`slice info: ${e.message}`);
        return null;
      }
    }
    const v = cachedInfo(item);
    return v && !v.error ? v : null;
  }

  async function download(p, destFile, { onProgress } = {}) {
    const item = await lookup(p);
    if (!item) throw new Error("That file isn't in the printer's storage listing.");
    if (typeof destFile !== 'string' || !path.isAbsolute(destFile)) throw new Error('download needs an absolute destination path');
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    const timeoutMs = Math.min(30 * 60_000, 60_000 + Math.ceil((item.size || 0) / 50_000) * 1000);
    const r = await run(['--download', item.path, '--out', destFile, '--max-bytes', String(MAX_DOWNLOAD_BYTES)], {
      timeoutMs,
      onEvent: (ev) => {
        if (ev.event === 'progress' && onProgress) onProgress({ bytes: ev.bytes, total: ev.total });
      },
    });
    const cleanup = () => {
      for (const f of [destFile, `${destFile}.part`]) {
        try {
          fs.unlinkSync(f);
        } catch {
          // not there
        }
      }
    };
    if (!r.ok) {
      try {
        fs.unlinkSync(`${destFile}.part`);
      } catch {
        // not there
      }
      throw new Error(r.reason);
    }
    const done = r.events.find((e) => e.event === 'download');
    if (done?.md5 && /^[0-9a-f]{32}$/i.test(done.md5)) {
      const actual = await new Promise((resolve, reject) => {
        const h = crypto.createHash('md5');
        fs.createReadStream(destFile)
          .on('data', (d) => h.update(d))
          .on('error', reject)
          .on('end', () => resolve(h.digest('hex')));
      });
      if (actual.toLowerCase() !== done.md5.toLowerCase()) {
        cleanup();
        throw new Error('The downloaded file was damaged on the way (checksum mismatch). Try again.');
      }
    }
  }

  function stop() {
    if (wantTimer) clearTimeout(wantTimer);
    wantTimer = null;
    for (const w of wantedThumbs.values()) w.resolve(null);
    wantedThumbs.clear();
    if (current) {
      try {
        current.kill('SIGTERM');
      } catch {
        // already gone
      }
    }
  }

  return {
    available,
    list,
    thumbnail,
    download,
    info,
    /** Last known availability without connecting: {ok, reason, checkedAt} or null. */
    status: () => (status ? { ok: status.ok, reason: status.reason, checkedAt: new Date(status.at).toISOString() } : null),
    /** True while print times for the listed model files are still being read in the background. */
    pending: (kind = 'model') => kind === 'model' && !!infoFill,
    stop,
  };
}
