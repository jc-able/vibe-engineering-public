/**
 * The printer's live state for the dashboard: one MQTT connection (TLS, port 8883, user bblp),
 * every report merged into one copy, and a throttled view model on the bus.
 *
 * Read-only: it subscribes and asks for `pushall` and `get_version`, nothing else. Controls go
 * through control.mjs (bambu-printer-mcp), never through here.
 *
 * Bus: emits 'report' (merged raw state) on every message and 'state' (view model) at most once a
 * second and only when something changed. Listens for 'refresh' (something in the extras changed).
 */
import os from 'node:os';
import crypto from 'node:crypto';
import { mergeReport, buildViewModel, viewModelSignature, jobNameOf, plateOf } from './normalize.mjs';

const OFFLINE_AFTER_MS = 30000;
const PUSHALL_EVERY_MS = 5 * 60000;
const STATE_MIN_GAP_MS = 1000;
const BACKOFF_MS = [2000, 4000, 8000, 15000, 30000, 60000];

/**
 * Plain words for MQTT and socket failures (never includes the access code). `service`: running as
 * the background service (service.mjs sets VIBE_UI_SERVICE=1). On macOS 15 and later (Darwin 24+)
 * the Local Network privacy setting can block it, and the socket then fails with EHOSTUNREACH ("No
 * route to host"), the same error as a printer that is off.
 */
export function describeMqttError(err, host, { platform = process.platform, release = os.release(), service = process.env.VIBE_UI_SERVICE === '1' } = {}) {
  const code = err && (err.code ?? err.errno);
  const msg = String((err && err.message) || err || '');
  if (code === 4 || code === 5 || code === 134 || code === 135 || /not authori[sz]ed|bad user ?name or password/i.test(msg)) {
    return { auth: true, message: 'The printer refused the access code. Check it on the printer screen, then run: node vibe.mjs configure' };
  }
  // The address is on the Device page already; messages that reach the browser leave it out.
  const where = '';
  if (code === 'ECONNREFUSED') return { message: `The printer${where} refused the connection. Is LAN access turned on?` };
  if (code === 'EHOSTUNREACH' && platform === 'darwin' && service && Number.parseInt(String(release), 10) >= 24) {
    return { message: `Can't reach the printer${where}. Is it on and on the same network? If so, macOS may be keeping the background dashboard off your local network: open System Settings > Privacy & Security > Local Network and turn on node.` };
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EHOSTDOWN') return { message: `Can't reach the printer${where}. Is it on and on the same network?` };
  if (code === 'ETIMEDOUT' || /timed? ?out/i.test(msg)) return { message: `The printer${where} didn't answer in time. Is it on and on the same network?` };
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { message: `Can't find the printer's address${where}. Run: node vibe.mjs configure` };
  if (code === 'ECONNRESET' || code === 'EPIPE') return { message: 'The printer closed the connection; trying again.' };
  return { message: `Printer connection problem: ${msg.split('\n')[0].slice(0, 160) || 'unknown error'}` };
}

export function createPrinter(ctx) {
  const bus = ctx.bus;
  const log = m => (ctx.log ? ctx.log(m) : undefined);
  let raw = {};
  let conn = { status: 'connecting', message: '', lastReportAt: null };
  let client = null;
  let started = false;
  let stopped = false;
  let fresh = false; // the next full report replaces the saved state (after a reconnect)
  let attempt = 0;
  let connectingSince = 0;
  let reconnectTimer = null;
  let pushTimer = null;
  let watchTimer = null;
  let stateTimer = null;
  let lastEmitAt = 0;
  let lastSig = '';
  let seq = 1;
  let extrasWarned = false;
  const hms = new Map(); // code -> {text, hidden}
  const hmsPending = new Set();

  function env() {
    // server.mjs makes ctx.printerEnv follow printer.env, so a `configure` run reaches us; a ctx
    // without it (a plain object) reads the file each time instead.
    try {
      if (ctx.printerEnv !== undefined) return ctx.printerEnv || null;
      return (ctx.vibe && ctx.vibe.readPrinterEnv && ctx.vibe.readPrinterEnv()) || null;
    } catch {
      return null;
    }
  }

  function configured(e) {
    return !!(e && e.PRINTER_HOST && e.BAMBU_SERIAL && e.BAMBU_TOKEN);
  }

  // Which address, serial and access code the current connection uses.
  const keyOf = e => (configured(e) ? [e.PRINTER_HOST, e.BAMBU_SERIAL, e.BAMBU_TOKEN].join('\n') : null);
  let usedKey = null;
  let usedSerial = null;

  function setConn(status, message = '') {
    if (conn.status === status && conn.message === message) return;
    conn = { ...conn, status, message };
    scheduleState();
  }

  function extras() {
    const e = env() || {};
    const model = (ctx.vibe && ctx.vibe.normalizeModel ? ctx.vibe.normalizeModel(e.BAMBU_MODEL) : null) || e.BAMBU_MODEL || null;
    const modelName = model && ctx.vibe && ctx.vibe.MODEL_PRESET_NAMES ? ctx.vibe.MODEL_PRESET_NAMES[model] || null : null;
    let wired = {};
    if (typeof ctx.extras === 'function') {
      try {
        wired = ctx.extras(raw) || {};
      } catch (err) {
        if (!extrasWarned) log(`view model extras failed: ${err.message}`);
        extrasWarned = true;
      }
    }
    const hmsText = {};
    for (const [code, v] of hms) hmsText[code] = v;
    return {
      version: ctx.vibe && ctx.vibe.VERSION,
      printerName: e.PRINTER_NAME || null,
      model,
      modelName,
      ...wired,
      hmsText,
      connection: { ...conn },
    };
  }

  function build() {
    return buildViewModel(raw, extras());
  }

  function scheduleState() {
    if (stateTimer || stopped) return;
    const wait = Math.max(0, lastEmitAt + STATE_MIN_GAP_MS - Date.now());
    stateTimer = setTimeout(() => {
      stateTimer = null;
      const vm = build();
      const sig = viewModelSignature(vm);
      if (sig === lastSig) return;
      lastSig = sig;
      lastEmitAt = Date.now();
      bus.emit('state', vm);
    }, wait);
    if (stateTimer.unref) stateTimer.unref();
  }

  function lookupAlerts() {
    const list = (raw.print && Array.isArray(raw.print.hms) && raw.print.hms) || [];
    if (!list.length || !ctx.vibe || typeof ctx.vibe.lookupHms !== 'function') return;
    const hex8 = n => (Number(n) >>> 0).toString(16).toUpperCase().padStart(8, '0');
    const prefix = String((env() || {}).BAMBU_SERIAL || '').slice(0, 3) || undefined;
    for (const h of list) {
      const code = (hex8(h && h.attr) + hex8(h && h.code)).match(/.{4}/g).join('-');
      if (hms.has(code) || hmsPending.has(code)) continue;
      hmsPending.add(code);
      Promise.resolve()
        .then(() => ctx.vibe.lookupHms(code, prefix))
        .then(r => hms.set(code, { text: (r && r.text) || null, hidden: !!(r && r.hidden) }))
        .catch(() => hms.set(code, { text: null, hidden: false }))
        .finally(() => {
          hmsPending.delete(code);
          scheduleState();
        });
    }
  }

  function publish(topic, payload) {
    if (!client) return;
    try {
      client.publish(topic, JSON.stringify(payload), { qos: 0 });
    } catch {}
  }

  function askForEverything(serial) {
    const topic = `device/${serial}/request`;
    publish(topic, { pushing: { sequence_id: String(seq++), command: 'pushall', version: 1, push_target: 1 } });
    publish(topic, { info: { sequence_id: String(seq++), command: 'get_version' } });
  }

  function onMessage(buf) {
    let msg;
    try {
      msg = JSON.parse(buf.toString('utf8'));
    } catch {
      return;
    }
    const isFull = !!(msg && msg.print && msg.print.gcode_state !== undefined && (msg.print.command === undefined || msg.print.command === 'push_status'));
    const next = mergeReport(raw, msg, { replace: fresh && isFull });
    if (fresh && isFull) fresh = false;
    if (next === raw) return;
    raw = next;
    if (msg.print) {
      conn = { ...conn, lastReportAt: new Date().toISOString() };
      attempt = 0;
      connectingSince = 0;
      if (conn.status !== 'online') setConn('online', '');
    }
    bus.emit('report', raw);
    lookupAlerts();
    scheduleState();
  }

  function cleanupClient() {
    clearInterval(pushTimer);
    pushTimer = null;
    const c = client;
    client = null;
    if (c) {
      c.removeAllListeners();
      c.on('error', () => {});
      try {
        c.end(true);
      } catch {}
    }
  }

  function scheduleReconnect(delay) {
    if (stopped || reconnectTimer) return;
    const wait = delay ?? BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, wait);
    if (reconnectTimer.unref) reconnectTimer.unref();
  }

  function connect() {
    if (stopped) return;
    cleanupClient();
    const e = env();
    if (!configured(e)) {
      setConn('unconfigured', 'No printer is set up yet. Run: node vibe.mjs configure');
      return;
    }
    let mqtt;
    try {
      mqtt = ctx.runtimeRequire('mqtt');
    } catch (err) {
      setConn('error', err.message || 'The printer connection needs the runtime. Run: node vibe.mjs install');
      return;
    }
    const host = e.PRINTER_HOST;
    const serial = e.BAMBU_SERIAL;
    usedKey = keyOf(e);
    usedSerial = serial;
    // Keep showing "offline" or a refused access code while retrying; otherwise say we're connecting.
    if (!['online', 'offline', 'error'].includes(conn.status)) setConn('connecting', 'Connecting to the printer…');
    if (!connectingSince) connectingSince = Date.now();
    fresh = true;
    let c;
    try {
      c = mqtt.connect(`mqtts://${host}:8883`, {
        username: 'bblp',
        password: e.BAMBU_TOKEN,
        clientId: `vibe-ui-${crypto.randomBytes(4).toString('hex')}`,
        rejectUnauthorized: false,
        reconnectPeriod: 0,
        connectTimeout: 10000,
        keepalive: 30,
        clean: true,
      });
    } catch (err) {
      const d = describeMqttError(err, host);
      setConn('error', d.message);
      scheduleReconnect();
      return;
    }
    client = c;
    c.on('connect', () => {
      if (client !== c) return;
      c.subscribe(`device/${serial}/report`, { qos: 0 }, err => {
        if (err) log(`subscribe failed: ${describeMqttError(err, host).message}`);
        askForEverything(serial);
      });
      clearInterval(pushTimer);
      pushTimer = setInterval(() => askForEverything(serial), PUSHALL_EVERY_MS);
      if (pushTimer.unref) pushTimer.unref();
    });
    c.on('message', (topic, payload) => {
      if (client === c) onMessage(payload);
    });
    c.on('error', err => {
      if (client !== c) return;
      const d = describeMqttError(err, host);
      if (d.auth) {
        setConn('error', d.message);
        cleanupClient();
        scheduleReconnect(60000);
        return;
      }
      if (conn.status !== 'online') log(d.message);
      if (conn.status === 'connecting') conn = { ...conn, message: d.message };
    });
    c.on('close', () => {
      if (client !== c) return;
      cleanupClient();
      scheduleReconnect();
    });
  }

  function watchdog() {
    if (stopped) return;
    const e = env();
    if (usedKey && configured(e) && keyOf(e) !== usedKey) {
      // `configure` saved a new address or access code (or another printer): connect with it now
      // instead of waiting for the old connection to fail.
      log('The printer settings changed; connecting again.');
      if (e.BAMBU_SERIAL !== usedSerial) {
        raw = {};
        hms.clear();
      }
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      attempt = 0;
      connectingSince = 0;
      conn = { status: 'connecting', message: 'Connecting to the printer…', lastReportAt: null };
      connect();
      scheduleState();
      return;
    }
    const now = Date.now();
    const last = conn.lastReportAt ? Date.parse(conn.lastReportAt) : 0;
    if (!client && !reconnectTimer && (conn.status === 'unconfigured' || conn.status === 'error')) {
      // printer.env may have been written, or the runtime installed, since we started.
      if (conn.status === 'unconfigured' ? configured(env()) : now - (watchdog.lastRetry || 0) > 60000) {
        watchdog.lastRetry = now;
        connect();
      }
      return;
    }
    if (conn.status === 'online' && now - last > OFFLINE_AFTER_MS) {
      setConn('offline', 'No word from the printer for 30 seconds. Is it on and on the same network?');
      // A silent connection is usually dead: start a fresh one.
      cleanupClient();
      scheduleReconnect(0);
    } else if (conn.status === 'connecting' && connectingSince && now - connectingSince > OFFLINE_AFTER_MS) {
      setConn('offline', conn.message && !/^Connecting/.test(conn.message) ? conn.message : "Can't reach the printer. Is it on and on the same network?");
    }
  }

  const onRefresh = () => scheduleState();

  return {
    start() {
      if (started) return;
      started = true;
      stopped = false;
      bus.on('refresh', onRefresh);
      watchTimer = setInterval(watchdog, 5000);
      if (watchTimer.unref) watchTimer.unref();
      connect();
      scheduleState();
    },
    stop() {
      stopped = true;
      started = false;
      bus.off('refresh', onRefresh);
      clearTimeout(reconnectTimer);
      clearTimeout(stateTimer);
      clearInterval(watchTimer);
      reconnectTimer = stateTimer = watchTimer = null;
      usedKey = usedSerial = null;
      cleanupClient();
    },
    raw() {
      return raw;
    },
    state() {
      return build();
    },
    refresh() {
      scheduleState();
    },
    connection() {
      return { ...conn };
    },
    /** The running job's name and plate (for thumbnails). */
    job() {
      const p = raw.print || {};
      return { name: jobNameOf(p), plate: plateOf(p), state: p.gcode_state || null };
    },
  };
}
