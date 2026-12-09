/**
 * Camera hub for the dashboard: ONE connection to the printer's camera, shared by every
 * browser watching the live view, the time-lapse recorder and snapshots.
 *
 *   X1 / X2 / H2 / P2S  RTSPS on port 322, turned into JPEG frames by ffmpeg
 *   A1 / P1             TLS on port 6000: an 80-byte login, then length-prefixed JPEG frames
 *
 * It starts when the first viewer or subscriber arrives and stops 10 s after the last one
 * leaves, so the printer's limited camera connections stay free. Read-only: it never changes
 * anything on the printer. The access code never leaves this file (ffmpeg errors are redacted).
 */
import fs from 'node:fs';
import tls from 'node:tls';
import { spawn } from 'node:child_process';

const DEFAULTS = { cameraFps: 10, cameraWidth: 1280 };
const IDLE_STOP_MS = 10000;
const FRESH_MS = 2000;
const BACKOFF_MIN_MS = 2000;
const BACKOFF_MAX_MS = 30000;
const NO_FRAME_MS = 20000;
const DOWNGRADE_DELAY_MS = 5000;
const MAX_VIEWERS = 12;
const MAX_JPEG_BYTES = 8 * 1024 * 1024;
/** A viewer with this much unsent data is too slow: it skips frames until it catches up. */
const SLOW_CLIENT_BYTES = 1024 * 1024;

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const CRLF = Buffer.from('\r\n');

export const LIVEVIEW_HINT = 'The printer camera did not answer: turn on LAN Only Liveview in the printer\'s network settings.';

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)
// ---------------------------------------------------------------------------

/**
 * Split a byte stream of back-to-back JPEGs (ffmpeg -f mjpeg) into whole frames on SOI/EOI.
 * Returns { push(chunk) }. onFrame gets a copy of each complete JPEG.
 */
export function createJpegSplitter(onFrame, { maxBytes = MAX_JPEG_BYTES, onError } = {}) {
  let buf = Buffer.alloc(0);
  let scanFrom = 2;
  return {
    push(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      for (;;) {
        if (buf.length < 2) return;
        if (buf[0] !== 0xff || buf[1] !== 0xd8) {
          const s = buf.indexOf(SOI);
          if (s < 0) {
            // Keep a trailing 0xFF: it may be the first half of the next SOI.
            buf = buf[buf.length - 1] === 0xff ? buf.subarray(buf.length - 1) : Buffer.alloc(0);
            scanFrom = 2;
            return;
          }
          buf = buf.subarray(s);
          scanFrom = 2;
        }
        const e = buf.indexOf(EOI, scanFrom);
        if (e < 0) {
          scanFrom = Math.max(2, buf.length - 1);
          if (buf.length > maxBytes) {
            buf = Buffer.alloc(0);
            scanFrom = 2;
            onError?.(new Error('The camera sent a picture that is too large.'));
          }
          return;
        }
        onFrame(Buffer.from(buf.subarray(0, e + 2)));
        buf = buf.subarray(e + 2);
        scanFrom = 2;
      }
    },
  };
}

/** The 80-byte login packet for the TLS camera on port 6000 (A1/P1). */
export function tcpAuthPacket(user, code) {
  const b = Buffer.alloc(80);
  b.writeUInt32LE(0x40, 0);
  b.writeUInt32LE(0x3000, 4);
  b.writeUInt32LE(0, 8);
  b.writeUInt32LE(0, 12);
  Buffer.from(String(user), 'ascii').copy(b, 16, 0, 32);
  Buffer.from(String(code), 'ascii').copy(b, 48, 0, 32);
  return b;
}

/**
 * Read port-6000 camera frames: a 16-byte header (first u32 LE = JPEG size) then the JPEG.
 * Returns { push(chunk) }.
 */
export function createTcpFrameReader(onFrame, onError, { maxBytes = MAX_JPEG_BYTES } = {}) {
  let buf = Buffer.alloc(0);
  let failed = false;
  return {
    push(chunk) {
      if (failed) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      while (buf.length >= 16) {
        const size = buf.readUInt32LE(0);
        if (size === 0 || size > maxBytes) {
          failed = true;
          onError?.(new Error('The camera sent data this dashboard does not understand.'));
          return;
        }
        if (buf.length < 16 + size) return;
        const jpeg = buf.subarray(16, 16 + size);
        buf = buf.subarray(16 + size);
        if (jpeg[0] === 0xff && jpeg[1] === 0xd8) onFrame(Buffer.from(jpeg));
      }
    },
  };
}

/** Remove secrets from text we might show (ffmpeg stderr): the code itself, its URL-encoded form and any URL login. */
export function redactSecrets(text, secrets = []) {
  let s = String(text || '');
  for (const secret of secrets) {
    if (!secret || String(secret).length < 3) continue;
    for (const form of new Set([String(secret), encodeURIComponent(String(secret))])) s = s.split(form).join('***');
  }
  return s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1***@');
}

/** ffmpeg arguments for the RTSPS camera (verified on an X2D: ~10 fps, first frame after ~3 s). */
export function rtspArgs({ url, fps, width }) {
  const vf = width > 0 ? ['-vf', `scale=${Math.round(width)}:-2`] : [];
  return ['-hide_banner', '-loglevel', 'error', '-tls_verify', '0', '-rtsp_transport', 'tcp', '-i', url, '-an', ...vf, '-f', 'mjpeg', '-q:v', '6', '-r', String(fps), 'pipe:1'];
}

/** Turn ffmpeg's stderr (already redacted) or a socket error into one plain sentence. */
export function cameraErrorMessage(text, { transport = 'rtsp' } = {}) {
  const s = String(text || '');
  if (/ENOENT|spawn .*ffmpeg/i.test(s) && transport === 'rtsp') return 'ffmpeg is not installed: run `brew install ffmpeg` (the camera on this printer needs it).';
  if (/\b401\b|\b403\b|Unauthorized|Forbidden|authenticat/i.test(s)) return 'The printer refused the camera login: check the access code with `vibe.mjs configure`.';
  if (/ECONNREFUSED|Connection refused/i.test(s)) return LIVEVIEW_HINT;
  if (/EHOSTUNREACH|ENETUNREACH|No route to host|Host is unreachable|Network is unreachable|ETIMEDOUT|timed out/i.test(s)) return 'Could not reach the printer: check that it is on and on the same network as this computer.';
  if (/\b503\b|Service Unavailable|too many/i.test(s)) return 'The printer camera is busy (another app may be watching it). Retrying.';
  if (/no picture/i.test(s)) return 'The printer camera did not send a picture: check that LAN Only Liveview is on.';
  const last = s.trim().split(/\r?\n/).filter(Boolean).pop();
  return last ? `The camera stream stopped: ${last.slice(0, 200)}` : 'The camera stream stopped.';
}

// ---------------------------------------------------------------------------
// Child processes are killed when the server exits
// ---------------------------------------------------------------------------

const liveChildren = new Set();
let exitHookInstalled = false;
function trackChild(proc) {
  liveChildren.add(proc);
  proc.once('close', () => liveChildren.delete(proc));
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      for (const p of liveChildren) {
        try {
          p.kill('SIGKILL');
        } catch {}
      }
    });
  }
}

// ---------------------------------------------------------------------------
// The hub
// ---------------------------------------------------------------------------

export function createCamera(ctx = {}, opts = {}) {
  // Timing overrides exist for the unit tests; the server uses the defaults.
  const T = { idle: opts.idleStopMs ?? IDLE_STOP_MS, backoffMin: opts.backoffMinMs ?? BACKOFF_MIN_MS, noFrame: opts.noFrameMs ?? NO_FRAME_MS, downgrade: opts.downgradeDelayMs ?? DOWNGRADE_DELAY_MS };
  const vibe = ctx.vibe || {};
  // Every address and code seen so far (host too: error text never needs the address). Earlier
  // ones stay so a connection made before `vibe.mjs configure` can't leak the old code.
  const secrets = new Set();
  /** The printer's camera settings, read on every use: `vibe.mjs configure` can change them while the server runs. */
  function conn() {
    const env = ctx.printerEnv || null;
    const host = env?.PRINTER_HOST || null;
    const code = env?.BAMBU_TOKEN || null;
    const model = (vibe.normalizeModel && vibe.normalizeModel(env?.BAMBU_MODEL)) || env?.BAMBU_MODEL || null;
    const transport = host && code ? ((vibe.cameraPort ? vibe.cameraPort(model) : 322) === 6000 ? 'tcp' : 'rtsp') : null;
    if (code) secrets.add(code);
    if (host) secrets.add(host);
    return { host, code, transport, key: `${transport}\n${host}\n${code}` };
  }
  const redact = text => redactSecrets(text, [...secrets]);
  const log = msg => {
    try {
      ctx.log?.(`camera: ${redact(msg)}`);
    } catch {}
  };

  const viewers = new Set(); // { res, busy, lastSent }
  const subs = new Set(); // { fn, interval, last }
  const waiters = new Set(); // snapshot promises: { finish }
  let up = null; // the running upstream connection
  let generation = 0;
  let latest = null; // { buf, at }
  let lastError = null;
  let backoff = T.backoffMin;
  let restartTimer = null;
  let idleTimer = null;
  let downgradeTimer = null;
  const frameTimes = [];

  function settings() {
    const s = { ...DEFAULTS, ...((ctx.settings && ctx.settings.get && ctx.settings.get()) || {}) };
    const fps = Math.min(30, Math.max(1, Math.round(Number(s.cameraFps) || DEFAULTS.cameraFps)));
    const w = Number(s.cameraWidth);
    const width = w === 0 ? 0 : Math.min(3840, Math.max(320, Math.round(w || DEFAULTS.cameraWidth)));
    return { fps, width };
  }

  function findFfmpeg() {
    const cfg = ctx.cfg || {};
    if (cfg.ffmpeg && fs.existsSync(cfg.ffmpeg)) return cfg.ffmpeg;
    if (vibe.which) return vibe.which('ffmpeg', vibe.extraBinDirs ? vibe.extraBinDirs() : []);
    return null;
  }

  /** Why the camera can't work at all (not a passing connection error), or null. */
  function unavailableReason(c = conn()) {
    if (!c.transport) return 'The printer is not set up yet: run `vibe.mjs configure`.';
    if (c.transport === 'rtsp' && !findFfmpeg()) return 'ffmpeg is not installed: run `brew install ffmpeg` (the camera on this printer needs it).';
    return null;
  }

  const consumers = () => viewers.size + subs.size + waiters.size;

  /** What the upstream should deliver right now. */
  function wanted() {
    const s = settings();
    if (viewers.size) return { fps: s.fps, width: s.width };
    let f = 0.5;
    for (const sub of subs) f = Math.max(f, 1000 / sub.interval);
    return { fps: Math.max(1, Math.ceil(f)), width: s.width };
  }

  function clearTimer(t) {
    if (t) clearTimeout(t);
    return null;
  }

  /** Re-check demand: start, stop (after the idle delay) or restart at a new frame rate. */
  function update() {
    const n = consumers();
    if (n === 0) {
      downgradeTimer = clearTimer(downgradeTimer);
      if ((up || restartTimer) && !idleTimer) {
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (consumers() === 0) stopUpstream();
        }, T.idle);
        idleTimer.unref?.();
      }
      return;
    }
    idleTimer = clearTimer(idleTimer);
    const c = conn();
    if (unavailableReason(c)) {
      if (up && up.key !== c.key) stopUpstream(); // the printer settings were removed
      return;
    }
    const want = wanted();
    if (!up) {
      if (!restartTimer) startUpstream(want);
      return;
    }
    if (up.key !== c.key) {
      // printer.env changed (new address, access code or model): reconnect with the new settings.
      downgradeTimer = clearTimer(downgradeTimer);
      restartNow();
      return;
    }
    if (up.transport !== 'rtsp' || (up.fps === want.fps && up.width === want.width)) {
      downgradeTimer = clearTimer(downgradeTimer);
      return;
    }
    if (want.fps > up.fps || want.width !== up.width) {
      downgradeTimer = clearTimer(downgradeTimer);
      restartNow();
    } else if (!downgradeTimer) {
      // Wait a moment before slowing down: a viewer reloading the page comes straight back.
      downgradeTimer = setTimeout(() => {
        downgradeTimer = null;
        const w = wanted();
        if (up && consumers() && (up.fps !== w.fps || up.width !== w.width)) restartNow();
      }, T.downgrade);
      downgradeTimer.unref?.();
    }
  }

  function restartNow() {
    stopUpstream();
    if (consumers() && !unavailableReason()) startUpstream(wanted());
  }

  function startUpstream(want) {
    restartTimer = clearTimer(restartTimer);
    const { host, code, transport, key } = conn();
    if (!transport) return;
    const gen = ++generation;
    const state = { gen, key, transport, fps: want.fps, width: want.width, startedAt: Date.now(), lastFrameAt: 0, stderr: '', stopping: false, kill: () => {} };
    up = state;
    const fail = text => onUpstreamEnd(gen, text);

    if (transport === 'rtsp') {
      const ffmpeg = findFfmpeg();
      const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      const url = `rtsps://bblp:${encodeURIComponent(code)}@${hostPart}:322/streaming/live/1`;
      let proc;
      try {
        proc = spawn(ffmpeg, rtspArgs({ url, fps: want.fps, width: want.width }), { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        return fail(e.message);
      }
      trackChild(proc);
      const splitter = createJpegSplitter(buf => onFrame(gen, buf), { onError: e => log(e.message) });
      proc.stdout.on('data', chunk => splitter.push(chunk));
      proc.stderr.on('data', d => (state.stderr = (state.stderr + d).slice(-4000)));
      proc.on('error', e => (state.stderr += `\n${e.code || ''} ${e.message}`));
      proc.on('close', (exitCode, signal) => fail(state.stderr || `ffmpeg exited (${signal || exitCode})`));
      state.kill = () => {
        try {
          proc.kill('SIGTERM');
        } catch {}
        const t = setTimeout(() => {
          try {
            if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
          } catch {}
        }, 2000);
        t.unref?.();
      };
    } else {
      const sock = tls.connect({ host, port: 6000, rejectUnauthorized: false });
      const reader = createTcpFrameReader(buf => onFrame(gen, buf), e => {
        state.stderr += `\n${e.message}`;
        sock.destroy();
      });
      sock.setNoDelay(true);
      sock.on('secureConnect', () => sock.write(tcpAuthPacket('bblp', code)));
      sock.on('data', chunk => reader.push(chunk));
      sock.on('error', e => (state.stderr += `\n${e.code || ''} ${e.message}`));
      sock.on('close', () => fail(state.stderr || (state.lastFrameAt ? 'The camera connection closed.' : 'The printer closed the camera connection before sending a picture (check the access code).')));
      state.kill = () => sock.destroy();
    }

    // No picture for a while: give up on this connection and try again.
    state.watchdog = setInterval(() => {
      if (up !== state) return clearInterval(state.watchdog);
      if (Date.now() - (state.lastFrameAt || state.startedAt) > T.noFrame) {
        state.stderr += '\nno picture';
        state.timedOut = true;
        state.kill();
      } else if (consumers()) update(); // picks up frame-rate changes made in Settings
    }, 2000);
    state.watchdog.unref?.();
  }

  function stopUpstream() {
    restartTimer = clearTimer(restartTimer);
    downgradeTimer = clearTimer(downgradeTimer);
    if (!up) return;
    const s = up;
    up = null;
    s.stopping = true;
    clearInterval(s.watchdog);
    s.kill();
  }

  function onUpstreamEnd(gen, text) {
    if (!up || up.gen !== gen) return; // a connection we already replaced or stopped
    const s = up;
    up = null;
    clearInterval(s.watchdog);
    const message = cameraErrorMessage(redact(s.timedOut ? 'no picture' : text), { transport: s.transport });
    lastError = message;
    log(message);
    // Snapshot callers hear about the failure now instead of waiting out their timeout.
    for (const w of [...waiters]) w.finish(new Error(message), null, { quiet: true });
    if (consumers() === 0) return update();
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (consumers() && !up && !unavailableReason()) startUpstream(wanted());
    }, backoff);
    restartTimer.unref?.();
    backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
  }

  function onFrame(gen, buf) {
    if (!up || up.gen !== gen) return;
    const now = Date.now();
    up.lastFrameAt = now;
    backoff = T.backoffMin;
    lastError = null;
    latest = { buf, at: now };
    frameTimes.push(now);
    while (frameTimes.length && now - frameTimes[0] > 5000) frameTimes.shift();
    for (const w of [...waiters]) w.finish(null, buf);
    for (const v of viewers) sendFrame(v, buf, now);
    for (const sub of subs) {
      if (now - sub.last < sub.interval * 0.95) continue;
      sub.last = now;
      try {
        sub.fn(buf);
      } catch (e) {
        log(`a frame subscriber failed: ${e.message}`);
      }
    }
  }

  function sendFrame(v, buf, now = Date.now()) {
    const res = v.res;
    if (res.destroyed || res.writableEnded) return removeViewer(v);
    // Slow client: skip this frame rather than queueing it.
    if (v.busy || (res.writableLength || 0) > SLOW_CLIENT_BYTES) return;
    // ffmpeg already delivers the viewer frame rate; only the port-6000 camera needs thinning here.
    if (up?.transport === 'tcp' && now - v.lastSent < v.minInterval * 0.9) return;
    v.lastSent = now;
    const head = Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
    let ok = true;
    try {
      ok = res.write(Buffer.concat([head, buf, CRLF]));
    } catch {
      return removeViewer(v);
    }
    if (!ok) {
      v.busy = true;
      res.once('drain', () => (v.busy = false));
    }
  }

  function removeViewer(v) {
    if (!viewers.delete(v)) return;
    try {
      if (!v.res.writableEnded) v.res.end();
    } catch {}
    update();
  }

  function sendJsonError(res, status, error) {
    try {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error }));
    } catch {}
  }

  return {
    status() {
      const { transport } = conn();
      const reason = unavailableReason();
      const now = Date.now();
      const recent = frameTimes.filter(t => now - t <= 5000);
      const fps = up && recent.length > 1 ? Math.round(((recent.length - 1) / Math.max(0.001, (recent[recent.length - 1] - recent[0]) / 1000)) * 10) / 10 : 0;
      return {
        available: !reason,
        transport,
        running: !!up,
        viewers: viewers.size,
        consumers: consumers(),
        fps,
        lastFrameAt: latest ? new Date(latest.at).toISOString() : null,
        error: reason || lastError,
      };
    },

    /** GET /api/camera/stream: an endless multipart MJPEG response. */
    stream(req, res) {
      const reason = unavailableReason();
      if (reason) return sendJsonError(res, 503, reason);
      if (viewers.size >= MAX_VIEWERS) return sendJsonError(res, 503, 'Too many live views are open. Close one and try again.');
      res.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        Pragma: 'no-cache',
        Connection: 'close',
        'X-Accel-Buffering': 'no',
      });
      res.socket?.setNoDelay?.(true);
      const v = { res, busy: false, lastSent: 0, minInterval: 1000 / settings().fps };
      viewers.add(v);
      if (latest && Date.now() - latest.at < FRESH_MS) sendFrame(v, latest.buf);
      const done = () => removeViewer(v);
      req?.on?.('close', done);
      res.on('close', done);
      res.on('error', done);
      update();
    },

    /** The latest frame if it is fresh, else start the camera briefly and wait for one. */
    snapshot({ timeoutMs = 8000 } = {}) {
      if (latest && Date.now() - latest.at < FRESH_MS) return Promise.resolve(latest.buf);
      const reason = unavailableReason();
      if (reason) return Promise.reject(new Error(reason));
      return new Promise((resolve, reject) => {
        const w = {};
        const timer = setTimeout(() => w.finish(new Error(lastError || `The camera did not send a picture within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
        w.finish = (err, buf, { quiet = false } = {}) => {
          if (!waiters.delete(w)) return;
          clearTimeout(timer);
          if (!quiet) update();
          if (err) reject(err);
          else resolve(buf);
        };
        waiters.add(w);
        update();
      });
    },

    /** fn(jpeg) at most `fps` times a second (the recorder uses about 1/interval). Returns unsubscribe. */
    subscribe(fn, { fps = 1 } = {}) {
      const sub = { fn, interval: 1000 / Math.max(0.01, Number(fps) || 1), last: 0 };
      subs.add(sub);
      update();
      return () => {
        if (subs.delete(sub)) update();
      };
    },

    /** End every viewer and the upstream connection (server shutdown). */
    stop() {
      idleTimer = clearTimer(idleTimer);
      for (const v of [...viewers]) {
        viewers.delete(v);
        try {
          v.res.end();
        } catch {}
      }
      subs.clear();
      for (const w of [...waiters]) w.finish(new Error('The camera was stopped.'));
      stopUpstream();
    },
  };
}
