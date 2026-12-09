/**
 * Printing history and the automatic time-lapse recorder for the local dashboard.
 *
 * It watches the printer's merged reports on the bus ('report'), turns gcode_state changes into job
 * start/end events ('job'), keeps <workspace>/history.json (newest first, at most 500 entries) and,
 * while a job runs, saves one camera picture per layer (as the printer's own time-lapse does), or one
 * every few seconds when the setting says so, into
 * <workspace>/timelapses/<slug>-<YYYYMMDD-HHMM>/frames/ and builds an MP4 with ffmpeg when it ends.
 *
 * It only reads from the printer; it never sends it anything. The job being printed survives a
 * restart of the dashboard: the active job is kept in <ui dir>/active-job.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { isCancelCode } from './normalize.mjs';

export { isCancelCode };

const fsp = fs.promises;

const HISTORY_CAP = 500;
const MIN_FRAMES = 10; // fewer frames than this make a video too short to be worth building
const VIDEO_FPS = 30;
const ACTIVE_STATES = new Set(['PREPARE', 'RUNNING', 'PAUSE']);
// The X2D reports FAILED a report or two before the code that says why, so a FAILED without the
// "stopped" code waits this long for it before the job counts as failed.
const FAIL_SETTLE_MS = 15 * 1000;
// A FAILED this soon after Stop was pressed on the dashboard is that stop.
const STOP_WINDOW_MS = 2 * 60 * 1000;
const PERSIST_EVERY_MS = 60000;
const FFMPEG_TIMEOUT_MS = 30 * 60 * 1000;
const SNAPSHOT_TIMEOUT_MS = 15 * 1000; // how long one layer picture may take to arrive
// The printer reports at least every few minutes (and printer.mjs asks for everything every 5), so a
// longer silence means the dashboard wasn't listening (the computer slept, or the dashboard was off).
const UNSEEN_GAP_MS = 12 * 60 * 1000;

// ---------------------------------------------------------------------------
// Pure helpers (exported for the tests and for other modules)
// ---------------------------------------------------------------------------

/** The print object of a merged report, whether it arrives flat or as {print:{...}}. */
export function printOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.print && typeof raw.print === 'object') return raw.print;
  return raw;
}

/**
 * The job name people should see: no folders, no ".gcode"/".3mf" suffix and no "checked-<uuid>-"
 * prefix (bambu-printer-mcp uploads every job under such a unique name).
 */
export function displayJobName(name) {
  let s = String(name ?? '').trim();
  s = s.split(/[\\/]/).pop();
  s = s.replace(/^checked-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '');
  for (let i = 0; i < 2; i++) s = s.replace(/\.(gcode\.3mf|3mf|gcode)$/i, '');
  return s.trim();
}

/** Identifies one print: task_id/subtask_id/job_id + the job name. */
export function jobKey(p) {
  const ids = ['task_id', 'subtask_id', 'job_id'].map(k => (p && p[k] !== undefined && p[k] !== null ? String(p[k]) : ''));
  return `${ids.join('/')}|${displayJobName(p && p.subtask_name)}`;
}

/** A folder-safe version of a job name: "Desk Organizer" -> "desk-organizer". */
export function slugify(name) {
  const s = String(name || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return s || 'print';
}

/** Local date and time as YYYYMMDD-HHMM. */
export function stamp(date = new Date()) {
  const d = new Date(date);
  const two = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
}

/** How a job that reached FAILED ended. */
export function failedResult(p) {
  return isCancelCode(p) ? 'cancelled' : 'failed';
}

// ---------------------------------------------------------------------------
// The history module
// ---------------------------------------------------------------------------

/**
 * createHistory(ctx, { camera, files, printer, ffmpeg })
 *   camera  camera hub (subscribe(fn, {fps}) -> unsubscribe); optional
 *   files   files module (idFor(source, path), jobThumb(name, plate)); optional
 *   printer printer module (raw()); optional, used to read the current state on start()
 *   ffmpeg  path to ffmpeg, or false to never build videos (tests); default: settings, config, PATH
 */
export function createHistory(ctx, { camera, files, printer, ffmpeg, failSettleMs = FAIL_SETTLE_MS } = {}) {
  const vibe = ctx.vibe;
  const workspace = ctx.workspace;
  const uiDir = (ctx.dirs && ctx.dirs.ui) || path.join(vibe.vibeHome(), 'ui');
  const historyFile = (ctx.files && ctx.files.history) || path.join(workspace, 'history.json');
  const activeFile = path.join(uiDir, 'active-job.json');
  const queuePath = path.join(workspace, 'queue.json');
  const timelapseRoot = path.join(workspace, 'timelapses');
  const log = msg => {
    try {
      (ctx.log || (() => {}))(`history: ${msg}`);
    } catch {}
  };
  const emit = (event, payload) => {
    try {
      if (ctx.bus) ctx.bus.emit(event, payload);
    } catch (e) {
      log(`a ${event} listener failed: ${e.message}`);
    }
  };
  const settings = () => {
    const defaults = { autoTimelapse: true, timelapseMode: 'layer', timelapseInterval: 6 };
    try {
      return { ...defaults, ...((ctx.settings && ctx.settings.get()) || {}) };
    } catch {
      return defaults;
    }
  };

  let entries = []; // newest first
  let active = null; // the job being printed (persisted to active-job.json)
  let pendingFail = null; // {at, timer}: FAILED seen, waiting briefly for the code that says why
  let stopAt = 0; // when Stop was last pressed on this dashboard
  let live = null; // {unsub, mode, interval} while the recorder is on ('layer': a picture per layer; 'interval': subscribed to the camera)
  let shot = null; // layer mode: the picture being fetched (one at a time)
  let shotAgain = false; // layer mode: another layer began while that picture was on its way
  let shotWarned = null; // key of the job already told that the camera gave no picture
  let chain = Promise.resolve(); // frame writes, in order
  const pending = new Set(); // video builds and other async work
  let lastPersist = 0;
  let started = false;

  // --- files ---------------------------------------------------------------

  const readJson = file => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  };

  const writeJson = (file, data) => {
    try {
      vibe.writeFileAtomic(file, JSON.stringify(data, null, 2) + '\n');
    } catch (e) {
      log(`could not write ${path.basename(file)}: ${e.message}`);
    }
  };

  const saveHistory = () => writeJson(historyFile, entries);

  const persistActive = () => {
    lastPersist = Date.now();
    if (active) writeJson(activeFile, active);
    else fs.rmSync(activeFile, { force: true });
  };

  const rel = abs => path.relative(workspace, abs).split(path.sep).join('/');
  const abs = relPath => path.resolve(workspace, ...String(relPath).split('/'));

  const sortEntries = list =>
    list.sort((a, b) => (Date.parse(b.endedAt || b.startedAt || 0) || 0) - (Date.parse(a.endedAt || a.startedAt || 0) || 0));

  const newId = () => 'h' + crypto.randomBytes(6).toString('hex');

  const durationOf = (a, b) => {
    const s = Date.parse(a);
    const e = Date.parse(b);
    return Number.isFinite(s) && Number.isFinite(e) && e >= s ? Math.round((e - s) / 1000) : null;
  };

  // --- seeding (once, when history.json doesn't exist yet) -------------------

  /**
   * One print seen from both the queue and a time-lapse folder becomes one entry: a time-lapse seed
   * whose name matches a queue seed that ended within 30 minutes of it lends that entry its video.
   */
  function mergeSeeded(list) {
    const WINDOW_MS = 30 * 60 * 1000;
    const out = list.slice();
    const queueSeeds = out.filter(e => e.source === 'queue');
    for (const t of out.filter(e => e.source === 'timelapse')) {
      const tEnd = Date.parse(t.endedAt);
      const tName = displayJobName(t.name).toLowerCase();
      if (!Number.isFinite(tEnd) || !tName) continue;
      const q = queueSeeds.find(e => !e.timelapse && displayJobName(e.name).toLowerCase() === tName && Math.abs(Date.parse(e.endedAt) - tEnd) <= WINDOW_MS);
      if (!q) continue;
      q.timelapse = t.timelapse;
      if (t.video) q.video = t.video;
      if (t.frames != null) q.frames = t.frames;
      out.splice(out.indexOf(t), 1);
    }
    return out;
  }

  function seedEntries() {
    const seeded = [];
    try {
      if (fs.existsSync(queuePath)) {
        const q = vibe.loadQueue(queuePath);
        for (const job of q.jobs) {
          let startedAt = null;
          for (const ev of job.history || []) {
            if (ev.event === 'started') startedAt = ev.at || null;
            else if (ev.event === 'finished' || ev.event === 'failed') {
              const result = ev.event === 'finished' ? 'finished' : /cancel/i.test(ev.note || '') ? 'cancelled' : 'failed';
              seeded.push({
                id: newId(),
                key: null,
                name: job.name || displayJobName(job.file),
                plate: job.plate || 1,
                startedAt,
                endedAt: ev.at || null,
                durationSec: durationOf(startedAt, ev.at),
                result,
                layers: null,
                totalLayers: null,
                printType: 'local',
                source: 'queue',
                queueId: job.id,
              });
              startedAt = null;
            }
          }
        }
      }
    } catch (e) {
      log(`could not read the queue for history: ${e.message}`);
    }
    let dirs = [];
    try {
      dirs = fs.readdirSync(timelapseRoot, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.'));
    } catch {}
    for (const d of dirs) {
      const dir = path.join(timelapseRoot, d.name);
      let names = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      const video = names.find(n => /\.mp4$/i.test(n) && !n.startsWith('.')) || null;
      const hasFinal = names.includes('final.jpg');
      if (!video && !hasFinal && !names.includes('frames')) continue;
      const meta = readJson(path.join(dir, 'meta.json')) || {};
      let mtime = null;
      try {
        mtime = fs.statSync(path.join(dir, video || (hasFinal ? 'final.jpg' : '.'))).mtime.toISOString();
      } catch {}
      seeded.push({
        id: newId(),
        key: null,
        name: meta.name || d.name,
        plate: null,
        startedAt: meta.startedAt || null,
        endedAt: meta.endedAt || mtime,
        durationSec: durationOf(meta.startedAt, meta.endedAt),
        // A folder left by `vibe.mjs timelapse` doesn't say how the print ended.
        result: ['finished', 'failed', 'cancelled'].includes(meta.result) ? meta.result : null,
        layers: null,
        totalLayers: null,
        printType: null,
        source: 'timelapse',
        timelapse: rel(dir),
        video,
        frames: Number.isFinite(meta.frames) ? meta.frames : null,
      });
    }
    return sortEntries(mergeSeeded(seeded)).slice(0, HISTORY_CAP);
  }

  function loadHistory() {
    if (!fs.existsSync(historyFile)) {
      entries = seedEntries();
      saveHistory();
      if (entries.length) log(`started the printing history with ${entries.length} earlier prints`);
      return;
    }
    const data = readJson(historyFile);
    entries = Array.isArray(data) ? data.filter(e => e && typeof e === 'object') : [];
    if (!Array.isArray(data)) log('history.json could not be read; starting a new list in memory');
    // Histories seeded by earlier versions could list one print twice (once from the queue, once from its time-lapse).
    const merged = mergeSeeded(entries);
    if (merged.length !== entries.length) {
      entries = merged;
      saveHistory();
    }
  }

  // --- the recorder ----------------------------------------------------------

  function ffmpegPath() {
    if (ffmpeg === false) return null;
    if (ffmpeg) return ffmpeg;
    const cfg = ctx.cfg || {};
    if (cfg.ffmpeg && fs.existsSync(cfg.ffmpeg)) return cfg.ffmpeg;
    try {
      return vibe.which('ffmpeg', vibe.extraBinDirs());
    } catch {
      return null;
    }
  }

  function recorderState() {
    const r = active && active.recorder;
    return {
      active: !!r,
      recording: !!(r && live),
      paused: !!(r && !live),
      frames: r ? r.frames : 0,
      name: r ? active.name : null,
      dir: r ? r.dir : null,
      startedAt: r ? r.startedAt : null,
    };
  }

  const emitRecorder = () => {
    const s = recorderState();
    emit('recorder', { active: s.active, frames: s.frames, name: s.name, dir: s.dir });
  };

  function newRecorderDir(name, when) {
    const base = `${slugify(name)}-${stamp(when)}`;
    let dirName = base;
    for (let i = 2; fs.existsSync(path.join(timelapseRoot, dirName)); i++) dirName = `${base}-${i}`;
    const dir = path.join(timelapseRoot, dirName);
    fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
    return dir;
  }

  /** Count the frames already on disk (frame_00001.jpg, frame_00002.jpg, … with no gaps). */
  function countFrames(framesDir) {
    let names;
    try {
      names = new Set(fs.readdirSync(framesDir));
    } catch {
      return 0;
    }
    let n = 0;
    while (names.has(frameName(n + 1))) n++;
    return n;
  }

  // vibe.timelapseFfmpegArgs reads frames/frame_%05d.jpg, the same names `vibe.mjs timelapse` writes.
  const frameName = n => `frame_${String(n).padStart(5, '0')}.jpg`;

  /** Append one picture to the job's folder. Pictures are written in order, one at a time. */
  function writeFrame(job, buf) {
    const r = job && job.recorder;
    if (!r || !Buffer.isBuffer(buf) || buf.length < 64) return chain;
    const dir = abs(r.dir);
    chain = chain
      .then(async () => {
        // A frame that arrived before the job ended is still written; finishRecording waits for it.
        const n = r.frames + 1;
        await fsp.mkdir(path.join(dir, 'frames'), { recursive: true });
        await fsp.writeFile(path.join(dir, 'frames', frameName(n)), buf);
        r.frames = n;
        // final.jpg is always the newest frame (the history thumbnail); replace it atomically.
        const tmp = path.join(dir, `.final.${process.pid}.tmp`);
        await fsp.writeFile(tmp, buf);
        await fsp.rename(tmp, path.join(dir, 'final.jpg'));
        if (active !== job) return;
        if (n % 10 === 0) persistActive();
        emitRecorder();
      })
      .catch(e => log(`could not save a time-lapse frame: ${e.message}`));
    return chain;
  }

  function saveFrame(buf) {
    const job = active;
    if (!job || !job.recorder || job.state !== 'RUNNING') return; // frames pause while the print is paused
    writeFrame(job, buf);
  }

  /**
   * Layer mode: fetch one picture now. One request at a time: if another layer begins while the
   * picture is on its way, one more is taken straight after, so quick layers never pile up.
   */
  function captureLayer() {
    const job = active;
    if (!job || !job.recorder || job.state !== 'RUNNING' || !live || live.mode !== 'layer') return;
    if (shot) {
      shotAgain = true;
      return;
    }
    const p = Promise.resolve()
      .then(() => camera.snapshot({ timeoutMs: SNAPSHOT_TIMEOUT_MS }))
      .then(
        buf => {
          if (active === job) saveFrame(buf);
        },
        e => {
          if (shotWarned === job.key) return;
          shotWarned = job.key;
          log(`no picture for a layer of ${job.name}: ${e.message}`);
        },
      )
      .finally(() => {
        if (shot === p) shot = null;
        if (!shotAgain) return;
        shotAgain = false;
        captureLayer();
      });
    shot = p;
  }

  /**
   * Layer mode: one picture when recording starts, then one each time the printer moves on to a new
   * layer (the layer before it is then complete). The last layer gets its picture when the job ends.
   */
  function syncLayerShot() {
    const r = active && active.recorder;
    if (!r || !live || live.mode !== 'layer' || active.state !== 'RUNNING') return;
    const layer = Number.isFinite(active.layerNow) ? active.layerNow : 0;
    if (!Number.isFinite(r.layer)) {
      r.layer = layer; // kept in active-job.json, so a restart doesn't repeat a layer
      captureLayer(); // the opening picture
      return;
    }
    if (layer === r.layer) return;
    const grew = layer > r.layer;
    // When layer 1 begins nothing is printed yet, and the opening picture already shows that.
    const stillEmpty = r.layer === 0 && layer === 1;
    // Follow the printer's number down as well as up: early in a job it can still be the last job's.
    r.layer = layer;
    if (grew && !stillEmpty) captureLayer();
  }

  function unsubscribe() {
    if (!live) return;
    try {
      live.unsub();
    } catch (e) {
      log(`camera unsubscribe failed: ${e.message}`);
    }
    live = null;
  }

  /** Start, resume or pause the recorder to match the job state and the settings. */
  function syncRecorder() {
    const s = settings();
    const interval = Math.max(2, Number(s.timelapseInterval) || 6);
    // A picture per layer needs a camera that hands over single pictures; without one, or when the
    // setting asks for it, a picture every few seconds.
    const mode = s.timelapseMode !== 'interval' && camera && typeof camera.snapshot === 'function' ? 'layer' : 'interval';
    const usable = !!camera && (mode === 'layer' || typeof camera.subscribe === 'function');
    const want = !!(active && active.state === 'RUNNING' && s.autoTimelapse && usable);
    if (!want) {
      if (live) {
        unsubscribe();
        emitRecorder();
        emit('refresh');
      }
      return;
    }
    let changed = false;
    if (!active.recorder) {
      try {
        const when = new Date();
        const dir = newRecorderDir(active.name, when);
        active.recorder = { dir: rel(dir), frames: 0, startedAt: when.toISOString() };
        persistActive();
        log(`recording a time-lapse of ${active.name} into ${active.recorder.dir}`);
        changed = true;
      } catch (e) {
        log(`could not start the time-lapse: ${e.message}`);
        return;
      }
    }
    if (live && (live.mode !== mode || (mode === 'interval' && live.interval !== interval))) unsubscribe();
    if (!live) {
      try {
        if (mode === 'layer') {
          // Nothing to subscribe to: syncLayerShot asks the camera for one picture per layer.
          live = { unsub: () => {}, mode };
        } else {
          const unsub = camera.subscribe(saveFrame, { fps: 1 / interval });
          live = { unsub: typeof unsub === 'function' ? unsub : () => {}, mode, interval };
        }
        active.recorder.mode = mode;
        changed = true;
      } catch (e) {
        log(`the camera refused the time-lapse: ${e.message}`);
      }
    }
    if (changed) {
      emitRecorder();
      emit('refresh');
    }
  }

  function runFfmpeg(bin, args) {
    return new Promise(resolve => {
      let stderr = '';
      let child;
      try {
        child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (e) {
        return resolve({ ok: false, error: e.message });
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, FFMPEG_TIMEOUT_MS);
      timer.unref();
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', d => (stderr = (stderr + d).slice(-4000)));
      child.on('error', e => {
        clearTimeout(timer);
        resolve({ ok: false, error: e.message });
      });
      child.on('close', code => {
        clearTimeout(timer);
        resolve({ ok: code === 0, error: code === 0 ? null : stderr.trim().split('\n').slice(-2).join(' ') || `ffmpeg exited with code ${code}` });
      });
    });
  }

  /**
   * After a job ends: write meta.json, build the MP4 and tidy the frames. Updates the history entry.
   * `lastPicture`: the end was seen as it happened, so a layer-mode recording gets one closing picture.
   */
  async function finishRecording(job, entry, { lastPicture = false } = {}) {
    const r = job.recorder;
    if (shot) await shot; // a layer picture still on its way
    if (lastPicture && r.mode === 'layer' && camera && typeof camera.snapshot === 'function') {
      // The printer counts a layer when it begins, so the last one has no picture of its own yet.
      try {
        await writeFrame(job, await camera.snapshot({ timeoutMs: SNAPSHOT_TIMEOUT_MS }));
      } catch (e) {
        log(`no closing picture of ${job.name}: ${e.message}`);
      }
    }
    await chain;
    if (entry.frames !== r.frames) {
      entry.frames = r.frames;
      saveHistory();
    }
    const dir = abs(r.dir);
    const framesDir = path.join(dir, 'frames');
    if (r.frames === 0) {
      // The camera never sent a picture (for example LAN Only Liveview is off): leave no empty folder behind.
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      delete entry.timelapse;
      delete entry.frames;
      saveHistory();
      log(`no camera frames arrived for ${job.name}; nothing recorded`);
      return;
    }
    writeJson(path.join(dir, 'meta.json'), { name: job.name, startedAt: job.startedAt, endedAt: job.endedAt, result: job.result, frames: r.frames });
    if (r.frames < MIN_FRAMES) {
      // Too short for a video; final.jpg stays as the history picture.
      await fsp.rm(framesDir, { recursive: true, force: true }).catch(() => {});
      log(`${r.frames} frame(s) of ${job.name}: too few for a video, kept the last picture`);
      return;
    }
    const bin = ffmpegPath();
    if (!bin) {
      log(`ffmpeg not found: kept ${r.frames} frames in ${r.dir}`);
      emit('toast', { level: 'warn', text: `ffmpeg isn't installed, so the time-lapse of ${job.name} wasn't built. Its frames are kept in ${r.dir}.` });
      return;
    }
    const out = path.join(dir, `${slugify(job.name)}.mp4`);
    const res = await runFfmpeg(bin, vibe.timelapseFfmpegArgs(framesDir, out, VIDEO_FPS));
    let size = 0;
    try {
      size = fs.statSync(out).size;
    } catch {}
    if (!res.ok || !size) {
      log(`building the time-lapse of ${job.name} failed: ${res.error || 'no video was written'}`);
      emit('toast', { level: 'warn', text: `The time-lapse of ${job.name} couldn't be built; its frames are kept in ${r.dir}.` });
      return;
    }
    await fsp.rm(framesDir, { recursive: true, force: true }).catch(e => log(`could not remove the frames: ${e.message}`));
    entry.video = path.basename(out);
    saveHistory();
    log(`time-lapse ready: ${rel(out)} (${r.frames} frames)`);
    emit('toast', { level: 'ok', text: `Time-lapse of ${job.name} is ready.` });
    emit('refresh');
  }

  const track = promise => {
    pending.add(promise);
    promise.finally(() => pending.delete(promise));
    return promise;
  };

  // --- the queue --------------------------------------------------------------

  /**
   * A queue job marked "printing" with the same name as the job that just ended gets marked done or
   * failed. When nobody saw how it ended (result null), it stays "printing" with a note: marking it
   * failed would put it back in the queue and could print a finished part a second time.
   */
  function updateQueue(job) {
    if (!fs.existsSync(queuePath)) return;
    try {
      const q = vibe.loadQueue(queuePath);
      const want = displayJobName(job.name).toLowerCase();
      const match = q.jobs.find(
        j => j.status === 'printing' && (String(j.name || '').toLowerCase() === want || displayJobName(j.file).toLowerCase() === want),
      );
      if (!match) return;
      if (!job.result) {
        match.history = Array.isArray(match.history) ? match.history : [];
        match.history.push({ at: new Date().toISOString(), event: 'note', note: 'ended while the dashboard was not watching; check the plate, then mark it done or failed' });
        vibe.saveQueue(queuePath, q);
        log(`queue job ${match.id} ended unseen: left for the person to mark`);
        emit('toast', { level: 'warn', text: `${job.name} ended while the dashboard wasn't watching, so it isn't known whether it finished. Check the plate, then ask your agent to mark the queue job done or failed.` });
        emit('refresh');
        return;
      }
      const note = job.result === 'cancelled' ? 'cancelled on the printer' : job.result === 'failed' ? 'failed on the printer' : '';
      vibe.queueFinish(q, match.id, { failed: job.result !== 'finished', note });
      vibe.saveQueue(queuePath, q);
      log(`marked queue job ${match.id} ${job.result}`);
      emit('refresh');
    } catch (e) {
      log(`could not update the queue: ${e.message}`);
    }
  }

  // --- job transitions -----------------------------------------------------------

  /** Progress fields from a report (also read from the report that ends the job). */
  function trackProgress(p) {
    const plate = Number(p.plate_idx ?? p.plate_id);
    if (Number.isInteger(plate) && plate > 0) active.plate = plate;
    const layer = Number(p.layer_num);
    if (Number.isFinite(layer)) {
      // A job first seen while it prepares still carries the last job's layer number until the
      // printer resets it (seen on an X2D: 26 from the print before, then 0, 1, 2, ...).
      if (active.staleLayer !== undefined && layer !== active.staleLayer) delete active.staleLayer;
      if (active.staleLayer === undefined) {
        active.layerNow = layer; // the layer being printed; `layers` is the highest one reached
        if (layer > (active.layers || 0)) active.layers = layer;
      }
    }
    const total = Number(p.total_layer_num);
    if (Number.isFinite(total) && total > 0) active.totalLayers = total;
    const pct = Number(p.mc_percent);
    if (Number.isFinite(pct)) active.percent = pct;
    if (p.print_type) active.printType = String(p.print_type);
  }

  function updateJob(p, state) {
    const prevState = active.state;
    active.state = state;
    // The last time the job was seen in progress, and how long it still had to go: the evidence for
    // when it ended if the dashboard misses the end.
    active.lastSeenAt = new Date().toISOString();
    const left = Number(p.mc_remaining_time);
    if (Number.isFinite(left) && left >= 0) active.remainingMin = left;
    active.name = displayJobName(p.subtask_name) || active.name;
    trackProgress(p);
    let important = prevState !== state;
    if (state === 'RUNNING' && !active.sawRunning) {
      active.sawRunning = true;
      important = true;
    }
    if (important || Date.now() - lastPersist > PERSIST_EVERY_MS) persistActive();
  }

  /** When the dashboard first sees a job already printing, estimate when it began from its progress. */
  function estimateStart(p) {
    const pct = Number(p.mc_percent);
    const left = Number(p.mc_remaining_time);
    if (Number.isFinite(pct) && Number.isFinite(left) && pct > 0 && pct < 100 && left >= 0) {
      const totalMin = left / (1 - pct / 100);
      return { at: new Date(Date.now() - (totalMin - left) * 60000).toISOString(), estimated: true };
    }
    return { at: new Date().toISOString(), estimated: false };
  }

  function startJob(p, state, { first }) {
    stopAt = 0; // a stop belongs to the job it was pressed for
    const start = first && state !== 'PREPARE' ? estimateStart(p) : { at: new Date().toISOString(), estimated: false };
    active = {
      key: jobKey(p),
      name: displayJobName(p.subtask_name) || 'Print',
      plate: null,
      startedAt: start.at,
      ...(start.estimated ? { startedAtEstimated: true } : {}),
      printType: p.print_type ? String(p.print_type) : null,
      layers: 0,
      totalLayers: null,
      percent: 0,
      state: null,
      sawRunning: false,
      recorder: null,
      // While a new job prepares, the report may still show the layer the last job ended on.
      ...(state === 'PREPARE' && Number(p.layer_num) > 0 ? { staleLayer: Number(p.layer_num) } : {}),
    };
    updateJob(p, state);
    persistActive();
    emit('job', { type: 'start', job: publicJob(active) });
    log(`job started: ${active.name}`);
  }

  /** `result` null: nobody saw how it ended. `endedAt` (ISO) when the end was only worked out afterwards. */
  function endJob(result, { endedAt, estimated = false } = {}) {
    const job = active;
    unsubscribe();
    active = null;
    stopAt = 0;
    if (pendingFail) {
      clearTimeout(pendingFail.timer);
      pendingFail = null;
    }
    job.endedAt = endedAt || new Date().toISOString();
    job.result = result;
    persistActive();
    const entry = {
      id: newId(),
      key: job.key,
      name: job.name,
      plate: job.plate,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      ...(estimated ? { endedAtEstimated: true } : {}),
      durationSec: durationOf(job.startedAt, job.endedAt),
      result,
      layers: job.layers || null,
      totalLayers: job.totalLayers || null,
      printType: job.printType,
      source: 'recorded',
      ...(job.recorder ? { timelapse: job.recorder.dir, frames: job.recorder.frames } : {}),
    };
    // Without a recorded picture, remember the sliced file's thumbnail if the files module knows it.
    if (!job.recorder && files && typeof files.jobThumb === 'function') {
      try {
        entry.thumbUrl = files.jobThumb(job.name, job.plate) || null;
      } catch {}
    }
    entries.unshift(entry);
    if (entries.length > HISTORY_CAP) entries.length = HISTORY_CAP;
    saveHistory();
    emit('job', { type: 'end', job: publicJob(job) });
    log(result ? `job ended (${result}${estimated ? ', seen afterwards' : ''}): ${job.name}` : `job ended while the dashboard wasn't watching, result unknown: ${job.name}`);
    updateQueue(job);
    if (job.recorder) {
      emit('recorder', { active: false, frames: job.recorder.frames, name: job.name, dir: job.recorder.dir });
      track(finishRecording(job, entry, { lastPicture: !!result && !estimated }).catch(e => log(`finishing the time-lapse failed: ${e.message}`)));
    }
    emit('refresh');
  }

  const publicJob = j => ({
    key: j.key,
    name: j.name,
    plate: j.plate,
    startedAt: j.startedAt,
    endedAt: j.endedAt || null,
    result: j.result || null,
    layers: j.layers || null,
    totalLayers: j.totalLayers || null,
    printType: j.printType || null,
  });

  /**
   * The dashboard missed this job's end (another job took its place, or it was already over when the
   * reports came back). Last seen at 99 % or more it finished; otherwise nobody knows how it ended,
   * so the result is null: no "stopped" notification, and the queue job isn't marked failed.
   */
  function endUnseen(job) {
    const done = Number(job.percent) >= 99;
    endJob(done ? 'finished' : null, unseenEndTime(job, done));
  }

  /**
   * When a job whose end wasn't seen ended: for a finished one, the last time it was seen running plus
   * the time it still had left (never later than now); otherwise the last time it was seen running.
   */
  function unseenEndTime(job, finished) {
    const seen = Date.parse(job.lastSeenAt);
    if (!Number.isFinite(seen)) return {};
    let at = seen;
    if (finished && Number.isFinite(Number(job.remainingMin))) at = Math.min(Date.now(), seen + Number(job.remainingMin) * 60000);
    return { endedAt: new Date(at).toISOString(), estimated: true };
  }

  /** True when the reports stopped long enough before this one that the job's end wasn't seen as it happened. */
  function missedTime(first) {
    const seen = Date.parse(active.lastSeenAt);
    if (!Number.isFinite(seen)) return first; // an active-job.json from before lastSeenAt was kept
    return Date.now() - seen > UNSEEN_GAP_MS;
  }

  let firstReport = true;
  let lastPrint = null; // the latest merged print object

  /** How a job that reached FAILED ended: the printer's code, or a Stop pressed here moments ago. */
  const endedResult = p => (isCancelCode(p) || (stopAt && Date.now() - stopAt < STOP_WINDOW_MS) ? 'cancelled' : 'failed');

  /** Start waiting (failSettleMs) for the code that says why the job reached FAILED at `at`. */
  function waitForReason(at) {
    pendingFail = { at, timer: setTimeout(() => settleFail(), failSettleMs) };
    if (typeof pendingFail.timer.unref === 'function') pendingFail.timer.unref();
  }

  /** End the job that reached FAILED while waiting for its reason, as of when FAILED was seen. */
  function settleFail() {
    if (!pendingFail) return;
    const { at, timer } = pendingFail;
    clearTimeout(timer);
    pendingFail = null;
    if (!active) return;
    try {
      endJob(endedResult(lastPrint || {}), { endedAt: at });
      syncRecorder();
    } catch (e) {
      log(`could not end the failed job: ${e.message}`);
    }
  }

  /** Stop pressed on this dashboard ('action' events from control.mjs). */
  function onAction(ev) {
    if (!ev || ev.action !== 'stop') return;
    if (ev.status === 'error') stopAt = 0;
    // Only a stop pressed while the job still prints can explain its FAILED. control.mjs sends
    // 'running' before the command goes out and 'ok' after; an 'ok' that arrives once the job has
    // ended, or a Stop pressed after the printer had already failed, must not mark anything stopped.
    else if ((ev.status === 'running' || ev.status === 'ok') && active && !pendingFail) stopAt = Date.now();
  }

  // Some firmware tidies the task ids when a job ends; the same name still means the same job.
  const sameJob = (p, key) => key === active.key || !p.subtask_name || displayJobName(p.subtask_name) === active.name;

  function onReport(raw) {
    const p = printOf(raw);
    if (!p || !p.gcode_state) return;
    const state = String(p.gcode_state).toUpperCase();
    const first = firstReport;
    firstReport = false;
    const key = jobKey(p);
    lastPrint = p;
    // Any report other than FAILED settles a failure still waiting for its reason.
    if (pendingFail && state !== 'FAILED') settleFail();
    if (active) {
      if (ACTIVE_STATES.has(state)) {
        if (key !== active.key) {
          if (!active.sawRunning) {
            // While preparing, the printer may still name the previous job for a moment: follow the new name.
            active.key = key;
          } else {
            endUnseen(active);
            startJob(p, state, { first });
          }
        }
        updateJob(p, state);
      } else if (state === 'FINISH' || state === 'FAILED') {
        if (sameJob(p, key)) {
          trackProgress(p);
          if (state === 'FINISH' || missedTime(first)) {
            // The printer says how it ended; after a gap in the reports, only the time is worked out.
            const result = state === 'FINISH' ? 'finished' : endedResult(p);
            endJob(result, missedTime(first) ? unseenEndTime(active, result === 'finished') : {});
          } else if (endedResult(p) === 'cancelled') {
            endJob('cancelled', pendingFail ? { endedAt: pendingFail.at } : {});
          } else if (!pendingFail) {
            // No reason yet: stop recording, and wait briefly for the code before calling it failed.
            active.state = 'FAILED';
            waitForReason(new Date().toISOString());
            active.failedAt = pendingFail.at; // a restart during the wait picks it up again
            persistActive();
          }
        } else if (pendingFail) settleFail();
        else endUnseen(active);
      } else if (state === 'IDLE') {
        // Idle straight after printing: the job was stopped. Idle after a gap: nobody saw how it ended.
        if (missedTime(first)) endUnseen(active);
        else endJob('cancelled');
      }
      // Other states (SLICING, INIT, UNKNOWN…) change nothing.
    } else if (ACTIVE_STATES.has(state)) {
      startJob(p, state, { first });
    }
    syncRecorder();
    syncLayerShot();
  }

  function safeOnReport(raw) {
    try {
      onReport(raw);
    } catch (e) {
      log(`could not follow the printer's state: ${e.message}`);
    }
  }

  function onSettings() {
    try {
      syncRecorder();
      syncLayerShot();
    } catch (e) {
      log(`could not apply the new settings: ${e.message}`);
    }
  }

  // --- public API ------------------------------------------------------------------

  function start() {
    if (started) return;
    started = true;
    loadHistory();
    const saved = readJson(activeFile);
    if (saved && saved.key && saved.startedAt) {
      active = { ...saved, state: null };
      if (active.recorder) {
        // Continue the same folder; count the frames already saved.
        active.recorder.frames = countFrames(path.join(abs(active.recorder.dir), 'frames'));
      }
      log(`continuing ${active.name} from before the restart`);
      // It had reached FAILED and was waiting for the reason: keep waiting, from the same moment.
      if (typeof saved.failedAt === 'string') waitForReason(saved.failedAt);
    }
    if (ctx.bus) {
      ctx.bus.on('report', safeOnReport);
      ctx.bus.on('settings', onSettings); // auto time-lapse or interval changed (server.mjs emits it)
      ctx.bus.on('action', onAction); // Stop pressed here
    }
    try {
      const raw = printer && typeof printer.raw === 'function' ? printer.raw() : null;
      if (raw && printOf(raw) && printOf(raw).gcode_state) safeOnReport(raw);
    } catch {}
  }

  function stop() {
    if (ctx.bus) {
      ctx.bus.off('report', safeOnReport);
      ctx.bus.off('settings', onSettings);
      ctx.bus.off('action', onAction);
    }
    if (pendingFail) {
      // Still active in active-job.json: after a restart the printer's FAILED report ends it again.
      clearTimeout(pendingFail.timer);
      pendingFail = null;
    }
    unsubscribe();
    if (active) persistActive(); // so a restart continues this job
    started = false;
    return flush();
  }

  /** Resolves when frame writes and video builds have finished (tests and shutdown). */
  async function flush() {
    while (shot) await shot;
    await chain;
    while (pending.size) await Promise.allSettled([...pending]);
  }

  /** History for the browser: no file paths, picture and video as file ids. */
  function list() {
    return entries.map(e => {
      let thumbUrl = e.thumbUrl || null;
      let timelapseId = null;
      if (files && typeof files.idFor === 'function' && e.timelapse) {
        try {
          const dir = abs(e.timelapse);
          const finalJpg = path.join(dir, 'final.jpg');
          if (fs.existsSync(finalJpg)) thumbUrl = '/api/files/thumb?id=' + files.idFor('local', finalJpg);
          if (e.video && fs.existsSync(path.join(dir, e.video))) {
            timelapseId = files.idFor('local', path.join(dir, e.video));
            if (!thumbUrl) thumbUrl = '/api/files/thumb?id=' + timelapseId;
          }
        } catch {}
      }
      return {
        id: e.id,
        key: e.key || null,
        name: e.name,
        plate: e.plate ?? null,
        startedAt: e.startedAt || null,
        endedAt: e.endedAt || null,
        durationSec: e.durationSec ?? durationOf(e.startedAt, e.endedAt),
        result: e.result ?? null,
        layers: e.layers ?? null,
        totalLayers: e.totalLayers ?? null,
        printType: e.printType ?? null,
        thumbUrl,
        timelapseId,
        source: e.source || 'recorded',
      };
    });
  }

  function recorder() {
    const s = recorderState();
    return { active: s.active, recording: s.recording, frames: s.frames, name: s.name, startedAt: s.startedAt };
  }

  /** The job being printed right now, or null (the same shape as the 'job' event's job). */
  function current() {
    return active ? publicJob(active) : null;
  }

  return { start, stop, list, recorder, current, flush };
}
