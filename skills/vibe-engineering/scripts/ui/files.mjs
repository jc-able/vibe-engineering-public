/**
 * Files for the dashboard's Files, Models, History and Queue pages.
 *
 * Three places hold files:
 *   local     the workspace on this computer: timelapses/, sliced/, models/, snapshots/
 *   printer   the USB drive / SD card in the printer, over FTPS (port 990). The drive can hold
 *             personal files, so ONLY print files are ever listed or read: *.3mf, *.gcode,
 *             *.gcode.3mf in /, /cache and /model, and *.mp4/*.avi in /timelapse (+ thumbnails).
 *   internal  the printer's own storage, through the internal-storage module (may be missing).
 *
 * File ids are opaque to the browser: base64url(JSON {s: source, p: path, n?: plate}), checked
 * on every use. Read-only towards the printer: nothing here uploads, deletes or controls anything
 * on it. Deleting is limited to time-lapses on this computer, which go to the macOS Trash, or to
 * <workspace>/.trash when Finder can't be used (Linux, or Finder refused).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { readZipFile, parseSliceInfo, mp4DurationFile } from './zip.mjs';

const VIDEO_RE = /\.(mp4|avi|mov|m4v)$/i;
const TIMELAPSE_RE = /\.(mp4|avi)$/i;
const PRINT_RE = /\.(gcode\.3mf|3mf|gcode)$/i;
const IMAGE_RE = /\.(png|jpe?g)$/i;
/** Workspace folders the browser may reach. history.json, queue.json, work/ stay private. */
const LOCAL_ROOTS = ['timelapses', 'sliced', 'models', 'snapshots'];
const FTP_IDLE_MS = 20000;
const FTP_LIST_TTL_MS = 30000;
const THUMB_DOWNLOAD_CAP = 200 * 1024 * 1024;
const DOWNLOAD_CAP = 4 * 1024 * 1024 * 1024;
const CACHE_HIGH = 3 * 1024 * 1024 * 1024;
const CACHE_LOW = 2 * 1024 * 1024 * 1024;
const PRINTER_MODEL_DIRS = ['/', '/cache', '/model'];
const FINDER_TIMEOUT_MS = 20000;
/** After Finder fails or is refused (nobody at the Mac to allow it), deletes skip it for a while. */
const FINDER_RETRY_MS = 10 * 60000;
const INTERNAL_OK_TTL_MS = 60000;
const INTERNAL_FAIL_TTL_MS = 15000;

/** The only printer (FTPS) paths that may ever be listed or read. */
export const PRINTER_PATTERNS = [/^\/timelapse\/[^/\\]+\.(mp4|avi)$/i, /^\/timelapse\/thumbnail\/[^/\\]+\.jpg$/i, /^\/(cache\/|model\/)?[^/\\]+\.(gcode\.3mf|3mf|gcode)$/i];

export function isAllowedPrinterPath(p) {
  if (typeof p !== 'string' || p.length > 512 || /[\x00-\x1f\x7f]/.test(p)) return false;
  if (p.split('/').some(seg => seg === '..' || seg === '.')) return false;
  return PRINTER_PATTERNS.some(re => re.test(p));
}

export function encodeId({ s, p, n }) {
  const o = { s, p };
  if (Number.isInteger(n) && n >= 1) o.n = n;
  return Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
}

/** -> {source, path, plate|null} or null for anything malformed. Does NOT check the path itself. */
export function decodeId(id) {
  if (typeof id !== 'string' || !id || id.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  let o;
  try {
    o = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  if (!['local', 'printer', 'internal'].includes(o.s)) return null;
  if (typeof o.p !== 'string' || !o.p || o.p.length > 1024 || /[\x00-\x1f\x7f]/.test(o.p)) return null;
  if (o.n !== undefined && !(Number.isInteger(o.n) && o.n >= 1 && o.n <= 999)) return null;
  return { source: o.s, path: o.p, plate: o.n ?? null };
}

/** "snowman.gcode.3mf" -> "snowman" */
export function stripPrintExt(name) {
  return String(name || '').replace(/(\.gcode)?\.3mf$/i, '').replace(/\.gcode$/i, '');
}

/** The name people see: no print extension and no "checked-<uuid>-" prefix from bambu-printer-mcp uploads. */
export function displayFileName(name) {
  const bare = stripPrintExt(name).replace(/^checked-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '');
  return bare || stripPrintExt(name);
}

/** Dates as FTP LIST prints them ("Dec  4 10:30", "Dec  4  2025") -> ISO string or null. */
export function parseFtpDate(raw, now = new Date()) {
  if (!raw) return null;
  const s = String(raw).trim().replace(/\s+/g, ' ');
  const m = s.match(/^([A-Za-z]{3}) (\d{1,2}) (?:(\d{1,2}):(\d{2})|(\d{4}))$/);
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  if (m) {
    const mon = months.indexOf(m[1].toLowerCase());
    if (mon < 0) return null;
    if (m[5]) return new Date(Number(m[5]), mon, Number(m[2])).toISOString();
    const d = new Date(now.getFullYear(), mon, Number(m[2]), Number(m[3]), Number(m[4]));
    if (d.getTime() - now.getTime() > 2 * 86400000) d.setFullYear(d.getFullYear() - 1);
    return d.toISOString();
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function safeFilename(name) {
  const s = String(name || 'file').replace(/[^\w.\- ()+]/g, '_').replace(/^\.+/, '').slice(0, 150);
  return s || 'file';
}

function sniffImage(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  return null;
}

function videoType(file) {
  if (/\.mov$/i.test(file)) return 'video/quicktime';
  if (/\.avi$/i.test(file)) return 'video/x-msvideo';
  return 'video/mp4';
}

const iso = d => {
  const t = d instanceof Date ? d.getTime() : Date.parse(d);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const sha = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 24);
const round1 = n => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const hidden = name => name.startsWith('.') || name.startsWith('~');
const thumbUrlFor = id => `/api/files/thumb?id=${id}`;
const mediaUrlFor = id => `/api/files/media?id=${id}`;
const downloadUrlFor = id => `/api/files/download?id=${id}`;

function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function readDirSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Files under dir (no symlinks, no hidden entries, skipping frames/ folders), up to `depth` levels. */
function walkFiles(dir, depth, test, out = []) {
  for (const d of readDirSafe(dir)) {
    if (hidden(d.name) || d.isSymbolicLink()) continue;
    const p = path.join(dir, d.name);
    if (d.isDirectory()) {
      if (depth > 1 && d.name !== 'frames') walkFiles(p, depth - 1, test, out);
    } else if (d.isFile() && test(d.name)) out.push(p);
  }
  return out;
}

function withTimeout(promise, ms, message) {
  let t;
  return Promise.race([promise, new Promise((_, reject) => (t = setTimeout(() => reject(new Error(message)), ms)))]).finally(() => clearTimeout(t));
}

// ---------------------------------------------------------------------------

export function createFiles(ctx = {}, opts = {}) {
  const { internal = null } = opts;
  const finderTrash = opts.finderTrash ?? process.platform === 'darwin';
  const osascript = opts.osascript || 'osascript'; // tests pass a stand-in
  const finderTimeoutMs = opts.finderTimeoutMs ?? FINDER_TIMEOUT_MS;
  const vibe = ctx.vibe || {};
  const ws = path.resolve(ctx.workspace || (ctx.cfg && ctx.cfg.workspace) || (vibe.defaultWorkspace ? vibe.defaultWorkspace() : path.join(os.homedir(), 'VibeEngineering')));
  const cacheDir = (ctx.dirs && ctx.dirs.cache) || path.join(os.tmpdir(), 'vibe-ui-cache');
  /** The printer's address and access code, read on every use: `vibe.mjs configure` can change them while the server runs. */
  const printerConn = () => {
    const env = ctx.printerEnv || null;
    return { host: env?.PRINTER_HOST || null, code: env?.BAMBU_TOKEN || null };
  };
  const log = msg => {
    try {
      ctx.log?.(`files: ${redact(msg)}`);
    } catch {}
  };
  const redact = text => {
    const { host, code } = printerConn();
    let s = typeof ctx.redact === 'function' ? ctx.redact(String(text || '')) : String(text || '');
    if (code && code.length >= 3) s = s.split(code).join('***');
    // File-server errors ("connect ECONNREFUSED <address>:990") reach the browser: leave the address out.
    if (host && host.length >= 3) s = s.split(host).join('the printer');
    return s;
  };

  // ---- local paths ----------------------------------------------------------

  function wsReal() {
    try {
      return fs.realpathSync(ws);
    } catch {
      return ws;
    }
  }

  function insideRoots(real) {
    const root = wsReal();
    return LOCAL_ROOTS.some(r => {
      const base = path.join(root, r);
      return real === base || real.startsWith(base + path.sep);
    });
  }

  function loadQueueSafe() {
    try {
      if (vibe.loadQueue && vibe.queueFile) return vibe.loadQueue(vibe.queueFile({ ...(ctx.cfg || {}), workspace: ws }));
    } catch {}
    return readJsonSafe(path.join(ws, 'queue.json')) || { jobs: [] };
  }

  /** A print file a queue job points at may live outside the workspace; allow exactly those. */
  function queueFileMatch(abs) {
    if (!PRINT_RE.test(abs)) return null;
    let real;
    try {
      real = fs.realpathSync(abs);
    } catch {
      return null;
    }
    for (const j of loadQueueSafe().jobs || []) {
      if (!j || typeof j.file !== 'string') continue;
      try {
        if (fs.realpathSync(j.file) === real) return real;
      } catch {}
    }
    return null;
  }

  /** Validated real path for a local id path (workspace-relative, or a queued file), or null. */
  function resolveLocal(p) {
    if (typeof p !== 'string' || !p || p.includes('\0')) return null;
    if (path.isAbsolute(p)) {
      let real;
      try {
        real = fs.realpathSync(p);
      } catch {
        return null;
      }
      if (insideRoots(real)) return real;
      return queueFileMatch(p);
    }
    const parts = p.split(/[\\/]+/).filter(Boolean);
    if (!parts.length || parts.some(x => x === '..' || x === '.')) return null;
    let real;
    try {
      real = fs.realpathSync(path.join(ws, ...parts));
    } catch {
      return null;
    }
    return insideRoots(real) ? real : null;
  }

  function idFor(source, p, { plate } = {}) {
    let rel = String(p || '');
    if (source === 'local' && path.isAbsolute(rel)) {
      // Workspace files get a workspace-relative id; anything else (a queued file elsewhere) stays absolute.
      let real = rel;
      try {
        real = fs.realpathSync(rel);
      } catch {}
      for (const [base, target] of [[ws, rel], [wsReal(), real]]) {
        const r = path.relative(base, target);
        if (r && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)) {
          rel = r.split(path.sep).join('/');
          break;
        }
      }
    }
    const n = Number(plate);
    return encodeId({ s: source, p: rel, n: Number.isInteger(n) && n >= 1 ? n : undefined });
  }

  // ---- caches -----------------------------------------------------------------

  const zipCache = new Map(); // file -> {key, info}
  const durationCache = new Map();

  function remember(map, key, value, max = 300) {
    map.set(key, value);
    if (map.size > max) map.delete(map.keys().next().value);
    return value;
  }

  /** What a .3mf holds: plates, slice info, plate pictures, whether it has G-code. Cached by size+mtime. */
  function sliceData(file, st = statSafe(file)) {
    if (!st) return null;
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = zipCache.get(file);
    if (hit && hit.key === key) return hit.info;
    let info;
    try {
      const zip = readZipFile(file);
      const names = zip.names();
      const pngs = new Map();
      for (const n of names) {
        const m = n.match(/^Metadata\/plate_(\d+)\.png$/);
        if (m) pngs.set(Number(m[1]), n);
      }
      const gcodePlates = names.map(n => n.match(/^Metadata\/plate_(\d+)\.gcode$/)).filter(Boolean).map(m => Number(m[1]));
      let slice = null;
      if (zip.has('Metadata/slice_info.config')) {
        try {
          slice = parseSliceInfo(zip.read('Metadata/slice_info.config', { maxBytes: 4 * 1024 * 1024 }).toString('utf8'));
        } catch {}
      }
      if (!slice || !slice.plates.length) {
        const idx = [...new Set([...gcodePlates, ...pngs.keys()])].sort((a, b) => a - b);
        slice = { plates: idx.map(index => ({ index, printTimeSec: null, weightG: null, filaments: [] })), printTimeSec: slice?.printTimeSec ?? null, weightG: slice?.weightG ?? null };
      }
      info = { names, pngs, hasGcode: gcodePlates.length > 0, slice, zip };
    } catch (e) {
      info = { error: e.message, names: [], pngs: new Map(), hasGcode: false, slice: { plates: [], printTimeSec: null, weightG: null } };
    }
    remember(zipCache, file, { key, info }, 100);
    return info;
  }

  function plateImage(file, plate) {
    const info = sliceData(file);
    if (!info || info.error) return null;
    const n = plate || info.slice.plates[0]?.index || 1;
    const candidates = [`Metadata/plate_${n}.png`, `Metadata/plate_${n}_small.png`, `Metadata/top_${n}.png`, 'Metadata/plate_1.png', ...info.names.filter(x => /^Metadata\/[^/]+\.png$/i.test(x))];
    for (const name of candidates) {
      if (!info.names.includes(name)) continue;
      try {
        const body = info.zip.read(name, { maxBytes: 20 * 1024 * 1024 });
        const type = sniffImage(body);
        if (type) return { type, body };
      } catch {}
    }
    return null;
  }

  function videoDuration(file, st = statSafe(file)) {
    if (!st || !/\.(mp4|m4v|mov)$/i.test(file)) return null;
    const key = `${file}:${st.size}:${st.mtimeMs}`;
    if (durationCache.has(key)) return durationCache.get(key);
    return remember(durationCache, key, round1(mp4DurationFile(file)));
  }

  // ---- cache folder -------------------------------------------------------------

  function cachePath(kind, key, ext) {
    const dir = path.join(cacheDir, kind);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, sha(key) + ext);
  }

  let lastPrune = 0;
  function pruneCache() {
    if (Date.now() - lastPrune < 60000) return;
    lastPrune = Date.now();
    try {
      const files = [];
      for (const sub of ['remote', 'video', 'thumbs']) {
        for (const d of readDirSafe(path.join(cacheDir, sub))) {
          if (!d.isFile()) continue;
          const p = path.join(cacheDir, sub, d.name);
          const st = statSafe(p);
          if (st) files.push({ p, size: st.size, t: Math.max(st.atimeMs, st.mtimeMs) });
        }
      }
      let total = files.reduce((s, f) => s + f.size, 0);
      if (total <= CACHE_HIGH) return;
      files.sort((a, b) => a.t - b.t);
      for (const f of files) {
        if (total <= CACHE_LOW) break;
        fs.rmSync(f.p, { force: true });
        total -= f.size;
      }
    } catch {}
  }

  function findFfmpeg() {
    const cfg = ctx.cfg || {};
    if (cfg.ffmpeg && fs.existsSync(cfg.ffmpeg)) return cfg.ffmpeg;
    return vibe.which ? vibe.which('ffmpeg', vibe.extraBinDirs ? vibe.extraBinDirs() : []) : null;
  }

  function runFfmpeg(args, timeoutMs) {
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) return Promise.reject(new Error('ffmpeg is not installed: run `brew install ffmpeg`.'));
    return new Promise((resolve, reject) => {
      const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      proc.stderr.on('data', d => (err = (err + d).slice(-2000)));
      const t = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
      proc.on('error', reject);
      proc.on('close', code => {
        clearTimeout(t);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg failed: ${redact(err.trim().split('\n').pop() || `exit ${code}`)}`));
      });
    });
  }

  const inflight = new Map();
  function once(key, fn) {
    if (inflight.has(key)) return inflight.get(key);
    const p = Promise.resolve()
      .then(fn)
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  /** .avi (printer time-lapses) -> .mp4 the browser can play, once per file. */
  function transcodeToMp4(src) {
    const st = statSafe(src);
    const out = cachePath('video', `${src}:${st?.size}:${st?.mtimeMs}`, '.mp4');
    if (statSafe(out)?.size > 0) return Promise.resolve(out);
    return once(out, async () => {
      const tmp = out.replace(/\.mp4$/, `.part-${process.pid}.mp4`);
      try {
        await runFfmpeg(['-y', '-loglevel', 'error', '-i', src, '-an', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-f', 'mp4', tmp], 15 * 60000);
        fs.renameSync(tmp, out);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      pruneCache();
      return out;
    });
  }

  const failedExtracts = new Set();
  /** A picture for a local time-lapse: final.jpg/thumb.jpg, else the last saved frame, else one frame from the video. */
  async function timelapseThumbFile(file) {
    const root = path.join(wsReal(), 'timelapses');
    const dir = path.dirname(file);
    const base = path.basename(file).replace(VIDEO_RE, '');
    const own = dir !== root;
    const named = own ? ['final.jpg', 'thumb.jpg', 'thumbnail.jpg', 'cover.jpg', `${base}.jpg`] : [`${base}.jpg`, `${base}.thumb.jpg`];
    for (const n of named) {
      const p = path.join(dir, n);
      if (statSafe(p)?.isFile()) return p;
    }
    if (own) {
      const frames = readDirSafe(path.join(dir, 'frames'))
        .filter(d => d.isFile() && /\.jpe?g$/i.test(d.name) && !hidden(d.name))
        .map(d => d.name)
        .sort();
      if (frames.length) return path.join(dir, 'frames', frames[frames.length - 1]);
    }
    const st = statSafe(file);
    const out = cachePath('thumbs', `${file}:${st?.size}:${st?.mtimeMs}`, '.jpg');
    if (statSafe(out)?.size > 0) return out;
    if (failedExtracts.has(out)) return null;
    return once(out, async () => {
      const d = videoDuration(file, st);
      const at = d ? Math.max(0, d * 0.9 - 0.05) : 0;
      try {
        await runFfmpeg(['-y', '-loglevel', 'error', '-ss', at.toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out], 60000);
        return statSafe(out)?.size > 0 ? out : null;
      } catch (e) {
        failedExtracts.add(out);
        log(`no thumbnail for a time-lapse: ${e.message}`);
        return null;
      }
    });
  }

  // ---- local listings -------------------------------------------------------------

  function localTimelapses() {
    const root = path.join(ws, 'timelapses');
    const items = [];
    for (const file of walkFiles(root, 3, n => TIMELAPSE_RE.test(n))) {
      const st = statSafe(file);
      if (!st) continue;
      const dir = path.dirname(file);
      const meta = dir !== root ? readJsonSafe(path.join(dir, 'meta.json')) : null;
      const id = idFor('local', file);
      items.push({
        id,
        name: (meta && typeof meta.name === 'string' && meta.name) || path.basename(file).replace(VIDEO_RE, ''),
        kind: 'timelapse',
        source: 'local',
        size: st.size,
        mtime: iso(meta?.endedAt) || st.mtime.toISOString(),
        startedAt: iso(meta?.startedAt),
        result: meta?.result || null,
        durationSec: videoDuration(file, st),
        thumbUrl: thumbUrlFor(id),
        mediaUrl: mediaUrlFor(id),
        downloadUrl: downloadUrlFor(id),
        printable: false,
        deletable: true,
      });
    }
    return items.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  }

  /** Sliced files on this computer: sliced/*.3mf|*.gcode plus *.gcode.3mf anywhere under models/. */
  function localSlicedFiles() {
    const files = walkFiles(path.join(ws, 'sliced'), 1, n => PRINT_RE.test(n));
    files.push(...walkFiles(path.join(ws, 'models'), 3, n => /\.gcode\.3mf$/i.test(n)));
    return [...new Set(files)];
  }

  function platesWithThumbs(source, p, slice, pngs) {
    return slice.plates.map(pl => ({ ...pl, thumbUrl: pngs && pngs.has(pl.index) ? thumbUrlFor(idFor(source, p, { plate: pl.index })) : null }));
  }

  function localModelItem(file) {
    const st = statSafe(file);
    if (!st) return null;
    const id = idFor('local', file);
    const isZip = /\.3mf$/i.test(file);
    const info = isZip ? sliceData(file, st) : null;
    const slice = info?.slice || { plates: [], printTimeSec: null, weightG: null };
    return {
      id,
      name: displayFileName(path.basename(file)),
      kind: 'model',
      source: 'local',
      size: st.size,
      mtime: st.mtime.toISOString(),
      printTimeSec: slice.printTimeSec,
      weightG: slice.weightG,
      plates: platesWithThumbs('local', file, slice, info?.pngs),
      plateCount: slice.plates.length,
      thumbUrl: info && info.pngs.size ? thumbUrlFor(id) : null,
      mediaUrl: null,
      downloadUrl: downloadUrlFor(id),
      printable: !!info?.hasGcode,
      deletable: false,
    };
  }

  function localModels() {
    return localSlicedFiles()
      .map(localModelItem)
      .filter(Boolean)
      .sort((a, b) => b.mtime.localeCompare(a.mtime));
  }

  // ---- models page ----------------------------------------------------------------

  function slicedBaseName(file) {
    return stripPrintExt(path.basename(file)).replace(/[_-]sliced$/i, '').toLowerCase();
  }

  function models() {
    const root = path.join(ws, 'models');
    const dirs = readDirSafe(root).filter(d => d.isDirectory() && !d.isSymbolicLink() && !hidden(d.name));
    const names = dirs.map(d => d.name);
    // Give each sliced file to the model it is named after: exact name first, else the longest prefix.
    const owner = new Map();
    for (const file of walkFiles(path.join(ws, 'sliced'), 1, n => /\.3mf$/i.test(n))) {
      const base = slicedBaseName(file);
      const exact = names.find(n => n.toLowerCase() === base);
      const prefix = names.filter(n => base.startsWith(n.toLowerCase()) && /[-_. ]/.test(base[n.length] || '')).sort((a, b) => b.length - a.length)[0];
      const who = exact || prefix;
      if (who) owner.set(file, who);
    }
    const out = [];
    for (const d of dirs) {
      const dir = path.join(root, d.name);
      const entries = readDirSafe(dir).filter(e => e.isFile() && !hidden(e.name));
      const lower = d.name.toLowerCase();
      const fileInfo = name => {
        const p = path.join(dir, name);
        const st = statSafe(p);
        const id = idFor('local', p);
        return { id, name, size: st?.size ?? null, downloadUrl: downloadUrlFor(id) };
      };
      const pick = re => {
        const list = entries.map(e => e.name).filter(n => re.test(n));
        return list.find(n => n.toLowerCase().startsWith(lower + '.')) || list.sort()[0];
      };
      const renderNames = entries
        .map(e => e.name)
        .filter(n => IMAGE_RE.test(n))
        .sort((a, b) => (/-iso\./i.test(b) ? 1 : 0) - (/-iso\./i.test(a) ? 1 : 0) || a.localeCompare(b));
      const files = {};
      const sc = pick(/\.sc$/i);
      const stl = pick(/\.stl$/i);
      const threemf = pick(/^(?!.*\.gcode\.3mf$).*\.3mf$/i);
      if (sc) files.sc = fileInfo(sc);
      if (stl) files.stl = fileInfo(stl);
      if (threemf) files.threemf = fileInfo(threemf);
      let updated = statSafe(dir)?.mtimeMs || 0;
      for (const e of entries) updated = Math.max(updated, statSafe(path.join(dir, e.name))?.mtimeMs || 0);
      const candidates = [...walkFiles(dir, 2, n => /\.gcode\.3mf$/i.test(n)), ...[...owner].filter(([, who]) => who === d.name).map(([f]) => f)];
      const best = candidates
        .map(f => ({ f, st: statSafe(f) }))
        .filter(x => x.st)
        .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)[0];
      let sliced = null;
      if (best) {
        const item = localModelItem(best.f);
        if (item) sliced = { id: item.id, name: item.name, printTimeSec: item.printTimeSec, weightG: item.weightG, plates: item.plates, plateCount: item.plateCount, thumbUrl: item.thumbUrl, printable: item.printable, size: item.size, mtime: item.mtime, downloadUrl: item.downloadUrl };
      }
      out.push({
        id: idFor('local', dir),
        name: d.name,
        dir: `models/${d.name}`,
        updatedAt: updated ? new Date(updated).toISOString() : null,
        renders: renderNames.map(n => thumbUrlFor(idFor('local', path.join(dir, n)))),
        files,
        sliced,
      });
    }
    return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  // ---- printer (FTPS) ---------------------------------------------------------------

  let ftpModuleError = null;
  function printerReason() {
    const { host, code } = printerConn();
    if (!host || !code) return 'The printer is not set up yet: run `vibe.mjs configure`.';
    if (ftpModuleError) return ftpModuleError;
    if (typeof ctx.runtimeRequire !== 'function') return 'The printer file reader is missing: run `vibe.mjs install` first.';
    return null;
  }

  function ftpError(e) {
    const s = redact(`${e && e.code ? e.code + ' ' : ''}${(e && e.message) || e}`);
    if (/ECONNREFUSED/.test(s)) return 'The printer\'s file server did not answer (FTPS, port 990).';
    if (/530|Login|auth/i.test(s)) return 'The printer refused the file login: check the access code with `vibe.mjs configure`.';
    if (/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|Timeout/i.test(s)) return 'Could not reach the printer\'s file server: check that it is on and on the same network.';
    if (/run vibe\.mjs install|Cannot find module/i.test(s)) return 'The printer file reader is missing: run `vibe.mjs install` first.';
    return `Reading the printer's files failed: ${s.slice(0, 200)}`;
  }

  const listCache = new Map(); // dir -> {at, files}

  // One serialized connection, closed after 20 s of quiet.
  const ftp = (() => {
    let client = null;
    let clientKey = null;
    let idle = null;
    let chain = Promise.resolve();
    function close() {
      clearTimeout(idle);
      idle = null;
      if (client) {
        try {
          client.close();
        } catch {}
        client = null;
      }
    }
    async function connect() {
      const { host, code } = printerConn();
      const key = `${host}\n${code}`;
      if (clientKey !== null && key !== clientKey) {
        // printer.env changed: the open connection and the listings belong to the old settings.
        close();
        listCache.clear();
      }
      clientKey = key;
      if (client && !client.closed) return client;
      let mod;
      try {
        mod = ctx.runtimeRequire('basic-ftp');
      } catch (e) {
        ftpModuleError = 'The printer file reader is missing: run `vibe.mjs install` first.';
        throw e;
      }
      const c = new mod.Client(20000);
      c.ftp.verbose = false;
      // `host` in secureOptions lets the data connections resume the TLS session (the X2D requires it).
      await c.access({ host, port: 990, user: 'bblp', password: code, secure: 'implicit', secureOptions: { rejectUnauthorized: false, host } });
      const sock = c.ftp && c.ftp.socket;
      if (sock && typeof sock.getSession === 'function' && !sock.getSession()) {
        await new Promise(resolve => {
          const t = setTimeout(resolve, 1000);
          sock.once('session', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      client = c;
      return c;
    }
    function run(fn) {
      const p = chain.then(async () => {
        clearTimeout(idle);
        try {
          return await fn(await connect());
        } catch (e) {
          close();
          throw e;
        } finally {
          if (client) {
            idle = setTimeout(close, FTP_IDLE_MS);
            idle.unref?.();
          }
        }
      });
      chain = p.catch(() => {});
      return p;
    }
    return { run, close };
  })();

  /** Files in one printer folder whose names pass `test`. Other names are dropped before anything else sees them. */
  async function ftpList(dir, test) {
    const key = `${printerConn().host}|${dir}|${test}`;
    const hit = listCache.get(key);
    if (hit && Date.now() - hit.at < FTP_LIST_TTL_MS) return hit.files;
    const raw = await ftp.run(async c => {
      try {
        return await c.list(dir);
      } catch (e) {
        if (e && (e.code === 550 || /550/.test(e.message))) return []; // folder doesn't exist
        throw e;
      }
    });
    const files = [];
    for (const e of raw) {
      if (!e || !(e.isFile ?? e.type === 1) || typeof e.name !== 'string' || !test.test(e.name)) continue;
      const remote = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
      if (!isAllowedPrinterPath(remote)) continue;
      files.push({ name: e.name, path: remote, size: Number(e.size) || 0, mtime: (e.modifiedAt && iso(e.modifiedAt)) || parseFtpDate(e.rawModifiedAt) });
    }
    listCache.set(key, { at: Date.now(), files });
    return files;
  }

  async function printerEntry(remote) {
    const dir = path.posix.dirname(remote);
    const test = dir === '/timelapse' ? /\.(mp4|avi)$/i : dir === '/timelapse/thumbnail' ? /\.jpg$/i : PRINT_RE;
    return (await ftpList(dir, test)).find(f => f.path === remote) || null;
  }

  function remoteCacheFile(source, remote, entry) {
    const ext = (remote.match(/(\.gcode\.3mf|\.[a-z0-9]+)$/i) || ['.bin'])[0].toLowerCase();
    return cachePath('remote', `${source}:${remote}:${entry?.size}:${entry?.mtime}`, ext);
  }

  /** Copy a printer file into the cache (once) and return the local path. */
  async function fetchPrinterFile(remote, maxBytes = DOWNLOAD_CAP) {
    if (!isAllowedPrinterPath(remote)) return null;
    const entry = await printerEntry(remote);
    if (!entry) return null;
    if (entry.size > maxBytes) throw new Error(`That file is ${Math.round(entry.size / 1048576)} MB, more than this page will copy from the printer.`);
    const dest = remoteCacheFile('printer', remote, entry);
    if (statSafe(dest)?.size === entry.size && entry.size > 0) return dest;
    return once(dest, async () => {
      const tmp = `${dest}.part-${process.pid}`;
      try {
        await ftp.run(c => c.downloadTo(tmp, remote));
        fs.renameSync(tmp, dest);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      pruneCache();
      return dest;
    });
  }

  function cachedRemote(source, remote, entry) {
    const f = remoteCacheFile(source, remote, entry);
    return statSafe(f)?.size > 0 ? f : null;
  }

  async function printerList(kind) {
    if (kind === 'timelapse') {
      const videos = await ftpList('/timelapse', /\.(mp4|avi)$/i);
      const thumbs = new Set((await ftpList('/timelapse/thumbnail', /\.jpg$/i)).map(f => f.name.toLowerCase()));
      return videos
        .map(f => {
          const id = idFor('printer', f.path);
          const base = f.name.replace(VIDEO_RE, '');
          const cached = cachedRemote('printer', f.path, f);
          return {
            id,
            name: base,
            kind: 'timelapse',
            source: 'printer',
            size: f.size,
            mtime: f.mtime,
            durationSec: cached ? videoDuration(cached) : null,
            thumbUrl: thumbs.has(`${base.toLowerCase()}.jpg`) ? thumbUrlFor(id) : null,
            mediaUrl: mediaUrlFor(id),
            downloadUrl: downloadUrlFor(id),
            printable: false,
            deletable: false,
          };
        })
        .sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
    }
    const items = [];
    for (const dir of PRINTER_MODEL_DIRS) {
      for (const f of await ftpList(dir, PRINT_RE)) {
        const id = idFor('printer', f.path);
        const cached = /\.3mf$/i.test(f.name) ? cachedRemote('printer', f.path, f) : null;
        const info = cached ? sliceData(cached) : null;
        const slice = info?.slice || { plates: [], printTimeSec: null, weightG: null };
        items.push({
          id,
          name: displayFileName(f.name),
          kind: 'model',
          source: 'printer',
          folder: dir,
          size: f.size,
          mtime: f.mtime,
          printTimeSec: slice.printTimeSec,
          weightG: slice.weightG,
          plates: platesWithThumbs('printer', f.path, slice, info?.pngs),
          plateCount: slice.plates.length,
          thumbUrl: /\.3mf$/i.test(f.name) && f.size <= THUMB_DOWNLOAD_CAP ? thumbUrlFor(id) : null,
          mediaUrl: null,
          downloadUrl: downloadUrlFor(id),
          // Sliced 3MFs can be reprinted (copied into the workspace first); a cached copy without G-code can't.
          printable: /\.3mf$/i.test(f.name) && !(info && !info.error && !info.hasGcode),
          deletable: false,
        });
      }
    }
    return items.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  }

  // ---- internal storage ---------------------------------------------------------------

  let internalState = null; // {at, key, value:{ok, reason}}
  let internalChecking = null;
  // A failure is checked again sooner than a success, so "install X, then reload" works without a
  // restart; the internal-storage module rate-limits its own printer connections.
  const internalFresh = () => {
    if (!internalState) return false;
    const { host, code } = printerConn();
    if (internalState.key !== `${host}\n${code}`) return false;
    return Date.now() - internalState.at < (internalState.value.ok ? INTERNAL_OK_TTL_MS : INTERNAL_FAIL_TTL_MS);
  };
  function internalStatus() {
    if (!internal) return Promise.resolve({ ok: false, reason: 'Printer storage is not available on this computer.' });
    if (internalFresh()) return Promise.resolve(internalState.value);
    if (!internalChecking) {
      const { host, code } = printerConn();
      const key = `${host}\n${code}`;
      internalChecking = withTimeout(Promise.resolve().then(() => internal.available()), 45000, 'The printer storage check took too long.')
        .then(v => (v && typeof v === 'object' ? { ok: !!v.ok, reason: v.reason || null } : { ok: !!v, reason: null }))
        .catch(e => ({ ok: false, reason: e.message }))
        .then(value => {
          internalState = { at: Date.now(), key, value };
          internalChecking = null;
          return value;
        });
    }
    return internalChecking;
  }

  const internalKnown = new Map(); // path -> row (only paths the helper listed may be used)
  async function internalRows(kind) {
    const rows = (await internal.list(kind)) || [];
    const out = [];
    for (const r of rows) {
      if (!r || typeof r.path !== 'string' || !r.path || r.path.length > 1024 || /[\x00-\x1f]/.test(r.path)) continue;
      internalKnown.set(r.path, { ...r, kind });
      out.push(r);
    }
    if (internalKnown.size > 5000) internalKnown.delete(internalKnown.keys().next().value);
    return out;
  }

  async function internalList(kind) {
    const rows = await internalRows(kind);
    return rows
      .map(r => {
        const id = idFor('internal', r.path);
        const name = r.name || path.posix.basename(r.path);
        const entry = { size: r.size, mtime: r.mtime };
        const cached = cachedRemote('internal', r.path, entry);
        const info = kind === 'model' && cached && /\.3mf$/i.test(name) ? sliceData(cached) : null;
        // The internal-storage module reads slice info over the printer link, so a download isn't needed.
        const slice = info?.slice || (Array.isArray(r.plates) && r.plates.length
          ? { plates: r.plates, printTimeSec: r.printTimeSec ?? null, weightG: r.weightG ?? null }
          : { plates: [], printTimeSec: null, weightG: null });
        const base = {
          id,
          // Time-lapses carry the printed model's name (as Bambu Handy shows them); fall back to the file name.
          name: kind === 'model' ? displayFileName(name) : (String(r.title || '').trim() || name.replace(VIDEO_RE, '')),
          fileName: name,
          kind,
          source: 'internal',
          size: Number(r.size) || 0,
          mtime: iso(r.mtime),
          thumbUrl: thumbUrlFor(id),
          downloadUrl: downloadUrlFor(id),
          printable: kind === 'model' && /\.3mf$/i.test(name) && !(info && !info.error && !info.hasGcode),
          deletable: false,
        };
        if (kind === 'timelapse') return { ...base, printable: false, durationSec: round1(r.durationSec) ?? (cached ? videoDuration(cached) : null), mediaUrl: mediaUrlFor(id) };
        return { ...base, printTimeSec: slice.printTimeSec, weightG: slice.weightG, plates: platesWithThumbs('internal', r.path, slice, info?.pngs), plateCount: slice.plates.length, mediaUrl: null };
      })
      .sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  }

  async function internalEntry(p) {
    if (internalKnown.has(p)) return internalKnown.get(p);
    if (!internal) return null;
    const st = await internalStatus();
    if (!st.ok) return null;
    for (const kind of ['timelapse', 'model']) {
      try {
        await internalRows(kind);
      } catch {}
      if (internalKnown.has(p)) return internalKnown.get(p);
    }
    return null;
  }

  async function fetchInternalFile(p) {
    const row = await internalEntry(p);
    if (!row) return null;
    if (Number(row.size) > DOWNLOAD_CAP) throw new Error('That file is too large to copy from the printer.');
    const dest = remoteCacheFile('internal', p, { size: row.size, mtime: row.mtime });
    if (statSafe(dest)?.size > 0 && (!row.size || statSafe(dest).size === Number(row.size))) return dest;
    return once(dest, async () => {
      const tmp = `${dest}.part-${process.pid}`;
      try {
        await internal.download(p, tmp);
        fs.renameSync(tmp, dest);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      pruneCache();
      return dest;
    });
  }

  // ---- ids -> things --------------------------------------------------------------------

  /** Decode and validate an id. -> {source, path (real local path | remote path), plate} or null. */
  async function resolveId(id) {
    const d = decodeId(id);
    if (!d) return null;
    if (d.source === 'local') {
      const real = resolveLocal(d.path);
      return real ? { ...d, path: real } : null;
    }
    if (d.source === 'printer') return isAllowedPrinterPath(d.path) && !printerReason() ? d : null;
    if (d.source === 'internal') return (await internalEntry(d.path)) ? d : null;
    return null;
  }

  function readImageFile(file) {
    const st = statSafe(file);
    if (!st || !st.isFile() || st.size > 20 * 1024 * 1024) return null;
    const body = fs.readFileSync(file);
    const type = sniffImage(body);
    return type ? { type, body } : null;
  }

  async function thumb(id) {
    const r = await resolveId(id);
    if (!r) return null;
    try {
      if (r.source === 'local') {
        const st = statSafe(r.path);
        if (!st) return null;
        if (st.isDirectory()) {
          const img = readDirSafe(r.path).find(e => e.isFile() && IMAGE_RE.test(e.name) && !hidden(e.name));
          return img ? readImageFile(path.join(r.path, img.name)) : null;
        }
        if (IMAGE_RE.test(r.path)) return readImageFile(r.path);
        if (/\.3mf$/i.test(r.path)) return plateImage(r.path, r.plate);
        if (VIDEO_RE.test(r.path)) {
          const f = await timelapseThumbFile(r.path);
          return f ? readImageFile(f) : null;
        }
        return null;
      }
      if (r.source === 'printer') {
        if (TIMELAPSE_RE.test(r.path)) {
          const t = `/timelapse/thumbnail/${path.posix.basename(r.path).replace(VIDEO_RE, '')}.jpg`;
          const f = await fetchPrinterFile(t, 20 * 1024 * 1024);
          return f ? readImageFile(f) : null;
        }
        if (/\.3mf$/i.test(r.path)) {
          const f = await fetchPrinterFile(r.path, THUMB_DOWNLOAD_CAP);
          return f ? plateImage(f, r.plate) : null;
        }
        return null;
      }
      if (r.source === 'internal') {
        const row = internalKnown.get(r.path);
        const out = cachePath('thumbs', `internal:${r.path}:${row?.size}:${row?.mtime}`, '.img');
        if (statSafe(out)?.size > 0) {
          const body = fs.readFileSync(out);
          return sniffImage(body) ? { type: sniffImage(body), body } : null;
        }
        const body = await once(out, () => internal.thumbnail(r.path));
        if (!body || !sniffImage(body)) return null;
        fs.writeFileSync(out, body);
        return { type: sniffImage(body), body };
      }
    } catch (e) {
      log(`thumbnail failed: ${e.message}`);
    }
    return null;
  }

  async function media(id) {
    const r = await resolveId(id);
    if (!r || !VIDEO_RE.test(r.path)) return null;
    let file = r.source === 'local' ? r.path : r.source === 'printer' ? await fetchPrinterFile(r.path) : await fetchInternalFile(r.path);
    if (!file) return null;
    if (/\.avi$/i.test(file)) file = await transcodeToMp4(file);
    const st = statSafe(file);
    return st ? { path: file, type: videoType(file), size: st.size } : null;
  }

  async function download(id) {
    const r = await resolveId(id);
    if (!r) return null;
    let file;
    if (r.source === 'local') file = statSafe(r.path)?.isFile() ? r.path : null;
    else if (r.source === 'printer') file = await fetchPrinterFile(r.path);
    else file = await fetchInternalFile(r.path);
    if (!file) return null;
    return { path: file, filename: safeFilename(path.basename(r.path)) };
  }

  let finderFailedAt = 0;
  const finderUsable = () => finderTrash && (!finderFailedAt || Date.now() - finderFailedAt >= FINDER_RETRY_MS);

  /**
   * Asks Finder to move `paths` to the Trash. Asynchronous on purpose: the first time, macOS asks
   * someone at the Mac to let the dashboard control Finder, and the server must keep running while
   * nobody answers. -> {ok, error}
   */
  function finderDelete(paths) {
    const script = ['on run argv', 'set l to {}', 'repeat with p in argv', 'set end of l to (POSIX file (contents of p) as alias)', 'end repeat', 'tell application "Finder" to delete l', 'end run'];
    return new Promise(resolve => {
      let err = '';
      let proc;
      try {
        proc = spawn(osascript, [...script.flatMap(line => ['-e', line]), ...paths], { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (e) {
        return resolve({ ok: false, error: e.message });
      }
      const t = setTimeout(() => proc.kill('SIGKILL'), finderTimeoutMs);
      proc.stderr.on('data', d => (err = (err + d).slice(-500)));
      proc.on('error', e => {
        clearTimeout(t);
        resolve({ ok: false, error: e.message });
      });
      proc.on('close', (status, signal) => {
        clearTimeout(t);
        resolve({ ok: status === 0 && paths.every(p => !fs.existsSync(p)), error: signal ? 'Finder did not answer in time' : err.trim() });
      });
    });
  }

  /**
   * What deleting one time-lapse moves: its whole folder when the folder holds nothing but this
   * recording (the video, pictures, meta.json, frames/), else only the video and the picture named
   * after it. A folder with other videos, other files or subfolders is never moved as a whole.
   */
  function deleteTargets(file, dir, root) {
    if (dir !== root) {
      const onlyThis = readDirSafe(dir).every(e => {
        if (path.join(dir, e.name) === file) return true;
        if (e.isDirectory()) return e.name === 'frames';
        return e.isFile() && (hidden(e.name) || IMAGE_RE.test(e.name) || e.name === 'meta.json');
      });
      if (onlyThis) return [dir];
    }
    const base = path.basename(file).replace(VIDEO_RE, '');
    const pictures = [`${base}.jpg`, `${base}.thumb.jpg`].map(n => path.join(dir, n)).filter(p => statSafe(p)?.isFile());
    return [file, ...pictures];
  }

  /** "~/…" for a path in the home folder: messages reach the browser. */
  function shownPath(p) {
    const home = os.homedir();
    return home && home.length > 1 && p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
  }

  async function remove(id) {
    const r = await resolveId(id);
    const no = { ok: false, message: 'Only time-lapses on this computer can be deleted here.' };
    if (!r || r.source !== 'local' || !TIMELAPSE_RE.test(r.path)) return no;
    const root = path.join(wsReal(), 'timelapses');
    if (!r.path.startsWith(root + path.sep)) return no;
    const dir = path.dirname(r.path);
    const meta = dir !== root ? readJsonSafe(path.join(dir, 'meta.json')) : null;
    // A folder still receiving frames belongs to a recording in progress.
    const frames = readDirSafe(path.join(dir, 'frames')).filter(e => e.isFile());
    let newest = statSafe(path.join(dir, 'final.jpg'))?.mtimeMs || 0;
    for (const e of frames) newest = Math.max(newest, statSafe(path.join(dir, 'frames', e.name))?.mtimeMs || 0);
    if (dir !== root && !meta?.endedAt && Date.now() - newest < 60000) return { ok: false, message: 'This time-lapse is still recording. Delete it after the print ends.' };
    let targets = deleteTargets(r.path, dir, root);
    const label = (meta && meta.name) || path.basename(r.path).replace(VIDEO_RE, '');
    if (finderUsable()) {
      const res = await finderDelete(targets);
      if (res.ok) {
        ctx.bus?.emit?.('refresh');
        return { ok: true, trash: 'system', message: `Moved "${label}" to the Trash.` };
      }
      finderFailedAt = Date.now();
      log(`Finder could not move a time-lapse to the Trash (${String(res.error || '').slice(0, 120)}); using the workspace .trash folder for the next ${FINDER_RETRY_MS / 60000} minutes`);
      targets = targets.filter(p => fs.existsSync(p)); // Finder may have moved some before it failed
    }
    const trash = path.join(ws, '.trash');
    try {
      fs.mkdirSync(trash, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      for (const t of targets) {
        const isDir = statSafe(t)?.isDirectory();
        const ext = isDir ? '' : path.extname(t);
        fs.renameSync(t, path.join(trash, `${path.basename(t, ext)}--${stamp}${ext}`));
      }
      ctx.bus?.emit?.('refresh');
      return { ok: true, trash: 'workspace', message: `Moved "${label}" to the hidden .trash folder in your workspace (${shownPath(trash)}). Empty that folder to free the space.` };
    } catch (e) {
      return { ok: false, message: `Could not delete "${label}": ${redact(e.message)}` };
    }
  }

  // ---- slice info and job thumbnails ------------------------------------------------------

  function sliceInfo(ref) {
    let file = null;
    if (typeof ref === 'string' && ref) {
      const d = !path.isAbsolute(ref) && /^[A-Za-z0-9_-]+$/.test(ref) ? decodeId(ref) : null;
      if (d && d.source === 'local') file = resolveLocal(d.path);
      else if (path.isAbsolute(ref)) file = ref;
      else file = resolveLocal(ref);
    }
    if (!file || !/\.3mf$/i.test(file)) return null;
    const info = sliceData(file);
    if (!info || info.error) return null;
    return { plates: info.slice.plates, printTimeSec: info.slice.printTimeSec, weightG: info.slice.weightG, printable: info.hasGcode };
  }

  /** Names a job or file may go by: as is, without "_plate_2", and without the "checked-<uuid>-" prefix bambu-printer-mcp adds on upload. */
  function nameKeys(name) {
    const base = stripPrintExt(String(name || '').trim()).toLowerCase();
    const bare = base.replace(/^checked-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/, '');
    return [...new Set([base, bare, base.replace(/[_ -]?plate[_ -]?\d+$/, ''), bare.replace(/[_ -]?plate[_ -]?\d+$/, '')])].filter(Boolean);
  }

  async function resolveJobThumb(jobName, plate) {
    await new Promise(r => setImmediate(r));
    const keys = nameKeys(jobName);
    const matches = n => nameKeys(n).some(k => keys.includes(k));
    for (const file of localSlicedFiles()) {
      if (!matches(path.basename(file)) && !matches(slicedBaseName(file))) continue;
      const info = sliceData(file);
      if (info && info.pngs.size) return thumbUrlFor(idFor('local', file, { plate }));
    }
    for (const job of loadQueueSafe().jobs || []) {
      if (!job || typeof job.file !== 'string' || !/\.3mf$/i.test(job.file)) continue;
      if (!matches(job.name) && !matches(path.basename(job.file))) continue;
      const info = sliceData(job.file);
      if (info && info.pngs.size) return thumbUrlFor(idFor('local', job.file, { plate }));
    }
    if (!printerReason()) {
      try {
        const files = [];
        for (const dir of PRINTER_MODEL_DIRS) files.push(...(await ftpList(dir, PRINT_RE)));
        const hit = files.find(f => /\.3mf$/i.test(f.name) && matches(f.name) && f.size <= THUMB_DOWNLOAD_CAP);
        if (hit) return thumbUrlFor(idFor('printer', hit.path, { plate }));
      } catch {}
    }
    if (internal && internalState?.value?.ok) {
      try {
        const hit = (await internalRows('model')).find(r => matches(r.name || path.posix.basename(r.path)));
        if (hit) return thumbUrlFor(idFor('internal', hit.path));
      } catch {}
    }
    return null;
  }

  const jobThumbs = new Map(); // "name|plate" -> {url, at, pending}
  function jobThumb(jobName, plateIdx) {
    if (!jobName) return null;
    const plate = Number(plateIdx) >= 1 ? Number(plateIdx) : 1;
    const key = `${jobName}|${plate}`;
    const hit = jobThumbs.get(key);
    const ttl = hit && hit.url ? 10 * 60000 : 60000;
    if (hit && (hit.pending || Date.now() - hit.at < ttl)) return hit.url;
    const entry = { url: hit ? hit.url : null, pending: true, at: Date.now() };
    remember(jobThumbs, key, entry, 50);
    resolveJobThumb(jobName, plate)
      .catch(() => null)
      .then(url => {
        const changed = url !== entry.url;
        Object.assign(entry, { url, pending: false, at: Date.now() });
        if (changed) ctx.bus?.emit?.('refresh');
      });
    return entry.url;
  }

  // ---- public ------------------------------------------------------------------------------

  function sources() {
    const p = printerReason();
    if (internal && !internalFresh()) internalStatus(); // refresh in the background
    const { host, code } = printerConn();
    // A check made with other printer settings says nothing about these.
    const current = internalState && internalState.key === `${host}\n${code}` ? internalState.value : null;
    const i = internal ? current : { ok: false, reason: 'Printer storage is not available on this computer.' };
    return [
      { id: 'local', label: 'This computer', available: true },
      { id: 'printer', label: 'Printer USB/SD', available: !p, ...(p ? { reason: p } : {}) },
      // Unknown until the first check finishes: offered, and the listing explains any problem.
      { id: 'internal', label: 'Printer storage', available: i ? !!i.ok : true, ...(i && !i.ok ? { reason: i.reason || 'Printer storage is not available.' } : {}), ...(i ? {} : { checking: true }) },
    ];
  }

  async function list({ kind = 'timelapse', source = 'local' } = {}) {
    if (kind !== 'timelapse' && kind !== 'model') return { source, available: false, error: 'Choose timelapse or model files.', items: [] };
    if (source === 'local') {
      try {
        if (kind === 'model') return { source, available: true, items: localModels() };
        // Where a delete will put the files, so the page's confirmation can say so.
        return { source, available: true, items: localTimelapses(), deleteTo: finderUsable() ? 'trash' : 'workspace' };
      } catch (e) {
        return { source, available: true, error: `Could not read the workspace: ${e.message}`, items: [] };
      }
    }
    if (source === 'printer') {
      const reason = printerReason();
      if (reason) return { source, available: false, error: reason, items: [] };
      try {
        return { source, available: true, items: await printerList(kind) };
      } catch (e) {
        log(`listing failed: ${e.message}`);
        return { source, available: false, error: ftpError(e), items: [] };
      }
    }
    if (source === 'internal') {
      const st = await internalStatus();
      if (!st.ok) return { source, available: false, error: st.reason || 'Printer storage is not available.', items: [] };
      try {
        const items = await internalList(kind);
        // Print times for a large library arrive in the background: the page asks again until they are in.
        const pending = typeof internal.pending === 'function' && !!internal.pending(kind);
        return { source, available: true, items, ...(pending ? { pending: true } : {}) };
      } catch (e) {
        return { source, available: false, error: `Reading the printer storage failed: ${redact(e.message)}`, items: [] };
      }
    }
    return { source, available: false, error: 'Unknown storage.', items: [] };
  }

  // ---- printing files from the printer, uploads -------------------------------------

  /** A name that isn't taken in dir: "name.ext", "name (2).ext", ... (ext may be ".gcode.3mf"). */
  function freeName(dir, base, ext) {
    for (let n = 1; n < 1000; n++) {
      const name = n === 1 ? `${base}${ext}` : `${base} (${n})${ext}`;
      if (!fs.existsSync(path.join(dir, name))) return name;
    }
    return `${base}-${Date.now()}${ext}`;
  }

  /**
   * A printable copy of a file inside the workspace. Local files are used as they are. Files on the
   * printer (USB or internal storage) are copied into <workspace>/sliced/, because prints are only
   * started from workspace files. An identical earlier copy is reused.
   */
  async function importForPrint(id) {
    const r = await resolveId(id);
    if (!r) return null;
    if (r.source === 'local') return statSafe(r.path)?.isFile() ? { path: r.path, imported: false } : null;
    const cached = r.source === 'printer' ? await fetchPrinterFile(r.path) : await fetchInternalFile(r.path);
    if (!cached) return null;
    const dir = path.join(wsReal(), 'sliced');
    fs.mkdirSync(dir, { recursive: true });
    const base = safeFilename(displayFileName(path.posix.basename(r.path))) || 'printer-file';
    const size = statSafe(cached)?.size;
    for (const candidate of [`${base}.gcode.3mf`, `${base} (from printer).gcode.3mf`]) {
      const st = statSafe(path.join(dir, candidate));
      if (st && st.size === size) return { path: path.join(dir, candidate), imported: false };
    }
    const name = fs.existsSync(path.join(dir, `${base}.gcode.3mf`)) ? freeName(dir, `${base} (from printer)`, '.gcode.3mf') : `${base}.gcode.3mf`;
    const dest = path.join(dir, name);
    fs.copyFileSync(cached, dest);
    ctx.bus?.emit?.('refresh');
    return { path: dest, imported: true };
  }

  /**
   * File an uploaded model where the dashboard shows it. tmp is a finished upload inside the workspace.
   *   sliced 3MF (has G-code)  -> <workspace>/sliced/<name>.gcode.3mf   (Files > Model, ready to print)
   *   project 3MF or STL       -> <workspace>/models/<name>/<name>.<ext> (Models page, slice it there)
   * -> {ok, sliced, id, name, path} or {ok:false, message}
   */
  function saveUpload(tmp, filename) {
    const original = path.basename(String(filename || '')).trim();
    const ext = (original.match(/\.(gcode\.3mf|3mf|stl)$/i) || [])[1];
    if (!ext) return { ok: false, message: 'Upload a .3mf or .stl file.' };
    const base = safeFilename(displayFileName(original).replace(/\.stl$/i, '')).replace(/\s+/g, ' ').trim() || 'model';
    let sliced = false;
    if (/3mf$/i.test(ext)) {
      const info = sliceData(tmp);
      if (!info || info.error) return { ok: false, message: "That file isn't a readable 3MF." };
      sliced = info.hasGcode;
    }
    let dest;
    if (sliced) {
      const dir = path.join(wsReal(), 'sliced');
      fs.mkdirSync(dir, { recursive: true });
      dest = path.join(dir, freeName(dir, base, '.gcode.3mf'));
    } else {
      const root = path.join(wsReal(), 'models');
      fs.mkdirSync(root, { recursive: true });
      const folder = freeName(root, base, '');
      fs.mkdirSync(path.join(root, folder));
      dest = path.join(root, folder, `${folder}.${ext.toLowerCase()}`);
    }
    fs.renameSync(tmp, dest);
    zipCache.delete(tmp);
    ctx.bus?.emit?.('refresh');
    return { ok: true, sliced, id: idFor('local', dest), name: path.basename(dest).replace(/(\.gcode)?\.3mf$|\.stl$/i, ''), path: dest };
  }

  /** The local path behind a file id, if it is a model file inside the workspace (for slicing). */
  async function localPath(id) {
    const r = await resolveId(id);
    return r && r.source === 'local' && statSafe(r.path)?.isFile() ? r.path : null;
  }

  return {
    idFor,
    sources,
    list,
    thumb,
    media,
    download,
    importForPrint,
    saveUpload,
    localPath,
    remove,
    models,
    sliceInfo,
    jobThumb,
    /** Close the printer file connection (server shutdown). */
    stop() {
      ftp.close();
    },
  };
}
