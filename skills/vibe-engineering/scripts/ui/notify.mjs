/**
 * Notifications without Bambu Handy.
 *
 * In LAN Only mode the cloud stops sending "print finished" and error alerts to the phone app. This
 * module watches the printer through the dashboard and sends its own:
 *   finished   a print ended normally
 *   failed     a print failed (or was stopped)
 *   paused     a running print paused (filament out, an error, someone pressed Pause)
 *   alert      the printer raised a new alert that people should see
 *
 * Channels (each optional, set in Settings > Notifications):
 *   this Mac   Notification Center through osascript (on by default on macOS)
 *   ntfy       a topic URL such as https://ntfy.sh/<private-topic> or a self-hosted ntfy server;
 *              the free ntfy app on the phone shows the alerts, even away from home
 *   webhook    any URL that takes a JSON POST (Home Assistant, Discord, Slack, n8n...); the body has
 *              title, message, text and content so the common formats work as they are
 *   browser    every open dashboard page gets a 'notify' event and shows it (and, when allowed, a
 *              system notification from the browser)
 *
 * Payloads carry the job name, the result and the printer model only: never the serial, address or
 * access code.
 *
 *   createNotifier(ctx, opts) -> { start(), stop(), test(), status(), handleState(vm), handleJob(ev) }
 *   opts.send   {mac, ntfy, webhook} replacements (tests)
 */
import { execFile } from 'node:child_process';

const DEDUPE_MS = 60 * 1000;
const SEND_TIMEOUT_MS = 10 * 1000;
const ALERT_TEXT_WAIT_MS = 20 * 1000;
const TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** "https://ntfy.sh/my-topic" -> {server: "https://ntfy.sh", topic: "my-topic"} or null. */
export function parseNtfyUrl(url) {
  let u;
  try {
    u = new URL(String(url || '').trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.search || u.hash) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (!parts.length) return null;
  const topic = parts.pop();
  if (!TOPIC_RE.test(topic)) return null;
  const base = parts.length ? `/${parts.join('/')}` : '';
  return { server: `${u.protocol}//${u.host}${base}`, topic };
}

/** A webhook URL we will POST to: http(s), no credentials in it, at most 500 characters. */
export function validWebhookUrl(url) {
  const s = String(url || '').trim();
  if (!s || s.length > 500) return false;
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname;
  } catch {
    return false;
  }
}

function duration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

const durationOf = (a, b) => {
  const t = Date.parse(b) - Date.parse(a);
  return Number.isFinite(t) && t > 0 ? t / 1000 : null;
};

/** The notification for a job event from history.mjs, or null when none is wanted. */
export function jobMessage(ev, { model } = {}) {
  if (!ev || ev.type !== 'end' || !ev.job) return null;
  const j = ev.job;
  const name = j.name || 'The print';
  const took = duration(durationOf(j.startedAt, j.endedAt));
  const on = model ? ` on the ${model}` : '';
  if (j.result === 'finished') return { event: 'finished', level: 'ok', title: 'Print finished', message: `${name} finished${on}${took ? ` after ${took}` : ''}. The plate is ready to clear.`, tags: ['white_check_mark'], priority: 4 };
  if (j.result === 'failed') return { event: 'failed', level: 'error', title: 'Print failed', message: `${name} failed${on}${took ? ` after ${took}` : ''}. Check the printer.`, tags: ['x'], priority: 5 };
  if (j.result === 'cancelled') return { event: 'failed', level: 'warn', title: 'Print stopped', message: `${name} was stopped${on}${took ? ` after ${took}` : ''}.`, tags: ['stop_sign'], priority: 3 };
  return null;
}

export function createNotifier(ctx, opts = {}) {
  const log = msg => {
    try {
      (ctx.log || (() => {}))(`notify: ${msg}`);
    } catch {}
  };
  const settings = () => (ctx.settings && typeof ctx.settings.get === 'function' ? ctx.settings.get() : {});
  const model = () => {
    try {
      const m = ctx.vibe && ctx.vibe.normalizeModel ? ctx.vibe.normalizeModel(ctx.printerEnv && ctx.printerEnv.BAMBU_MODEL) : null;
      return m && ctx.vibe.modelLabel ? ctx.vibe.modelLabel(m) : null;
    } catch {
      return null;
    }
  };
  const redact = text => (typeof ctx.redact === 'function' ? ctx.redact(text) : String(text));

  let started = false;
  let primed = false; // the first real report only records what is already there
  let lastJobState = null;
  let shownAlerts = new Set();
  const firstSeen = new Map(); // alert code -> when it first appeared
  const recent = new Map(); // key -> time sent
  const last = { at: null, results: null };

  // --- channels ------------------------------------------------------------------

  function sendMac(n) {
    if (opts.send && opts.send.mac) return opts.send.mac(n);
    if (process.platform !== 'darwin') return Promise.resolve({ ok: false, skipped: true, error: 'Only on macOS.' });
    return new Promise(resolve => {
      const script = ['on run argv', 'display notification (item 2 of argv) with title "Vibe Engineering" subtitle (item 1 of argv)', 'end run'];
      const args = script.flatMap(line => ['-e', line]).concat([n.title, n.message]);
      execFile('osascript', args, { timeout: SEND_TIMEOUT_MS }, err => resolve(err ? { ok: false, error: err.message } : { ok: true }));
    });
  }

  async function post(url, body, headers) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'vibe-engineering-dashboard', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    return { ok: true };
  }

  async function sendNtfy(n, url) {
    if (opts.send && opts.send.ntfy) return opts.send.ntfy(n, url);
    const t = parseNtfyUrl(url);
    if (!t) return { ok: false, error: 'The ntfy address should look like https://ntfy.sh/your-topic.' };
    try {
      // JSON publishing (POST to the server root) keeps titles with accents and emoji intact.
      return await post(t.server + '/', { topic: t.topic, title: n.title, message: n.message, tags: n.tags || [], priority: n.priority || 3 });
    } catch (e) {
      return { ok: false, error: `ntfy: ${e.message}` };
    }
  }

  async function sendWebhook(n, url) {
    if (opts.send && opts.send.webhook) return opts.send.webhook(n, url);
    if (!validWebhookUrl(url)) return { ok: false, error: 'The webhook address should start with https://.' };
    const text = `${n.title}: ${n.message}`;
    try {
      return await post(url, { source: 'vibe-engineering', event: n.event, title: n.title, message: n.message, text, content: text, printer: model(), at: new Date().toISOString() });
    } catch (e) {
      return { ok: false, error: `webhook: ${e.message}` };
    }
  }

  /** Send one notification to every channel that is turned on. -> {mac?, ntfy?, webhook?, browser} */
  async function send(n, { force = false } = {}) {
    const key = `${n.event}|${n.title}|${n.message}`;
    const now = Date.now();
    if (!force && recent.has(key) && now - recent.get(key) < DEDUPE_MS) return null;
    recent.set(key, now);
    for (const [k, t] of recent) if (now - t > DEDUPE_MS * 10) recent.delete(k);

    const s = settings();
    const clean = { ...n, title: redact(n.title), message: redact(n.message) };
    const results = { browser: { ok: true } };
    try {
      ctx.bus && ctx.bus.emit('notify', { event: clean.event, level: clean.level || 'info', title: clean.title, message: clean.message, at: new Date().toISOString() });
    } catch {}
    const jobs = [];
    if (s.notifyMac !== false) jobs.push(sendMac(clean).then(r => (results.mac = r)));
    if (s.notifyNtfy) jobs.push(sendNtfy(clean, s.notifyNtfy).then(r => (results.ntfy = r)));
    if (s.notifyWebhook) jobs.push(sendWebhook(clean, s.notifyWebhook).then(r => (results.webhook = r)));
    await Promise.all(jobs.map(p => p.catch(e => log(e.message))));
    for (const [ch, r] of Object.entries(results)) if (r && r.ok === false && !r.skipped) log(`${ch} failed: ${r.error}`);
    last.at = new Date().toISOString();
    last.results = results;
    return results;
  }

  // --- events -----------------------------------------------------------------------

  function handleJob(ev) {
    const n = jobMessage(ev, { model: model() });
    if (n) send(n).catch(e => log(e.message));
  }

  function handleState(vm) {
    if (!vm || typeof vm !== 'object') return;
    const state = vm.job && vm.job.state ? String(vm.job.state) : null;
    // printer.mjs sends a state before the printer has reported anything (job UNKNOWN, no alerts),
    // and keeps sending the last report while offline. Neither says what the printer is doing now,
    // so priming on them would turn a pause or an alert that was already there into a "new" one.
    if (!vm.connection || vm.connection.status !== 'online' || !state || state === 'UNKNOWN') return;
    const visible = (Array.isArray(vm.hms) ? vm.hms : []).filter(a => a && !a.hidden && a.code);
    if (!primed) {
      primed = true;
      lastJobState = state;
      shownAlerts = new Set(visible.map(a => a.code));
      return;
    }
    if (state === 'PAUSE' && lastJobState && lastJobState !== 'PAUSE') {
      const name = (vm.job && vm.job.name) || 'The print';
      const why = visible[0] && visible[0].text ? ` ${visible[0].text}` : '';
      send({ event: 'paused', level: 'warn', title: 'Print paused', message: `${name} is paused.${why}`.trim(), tags: ['pause_button'], priority: 4 }).catch(e => log(e.message));
    }
    lastJobState = state;
    const now = new Set(visible.map(a => a.code));
    for (const a of visible) {
      if (shownAlerts.has(a.code)) continue;
      if (!firstSeen.has(a.code)) firstSeen.set(a.code, Date.now());
      // The alert's text is looked up in the background: wait for it briefly so the message says something.
      if (!a.text && Date.now() - firstSeen.get(a.code) < ALERT_TEXT_WAIT_MS) continue;
      shownAlerts.add(a.code);
      send({ event: 'alert', level: 'warn', title: 'Printer alert', message: a.text || `Alert ${a.code}. Look it up on the printer's screen.`, tags: ['warning'], priority: 4 }).catch(e => log(e.message));
    }
    // A cleared alert can notify again if it comes back.
    for (const c of [...shownAlerts]) if (!now.has(c)) shownAlerts.delete(c);
    for (const c of [...firstSeen.keys()]) if (!now.has(c)) firstSeen.delete(c);
  }

  const onJob = ev => handleJob(ev);
  const onState = vm => handleState(vm);

  return {
    start() {
      if (started || !ctx.bus) return;
      started = true;
      ctx.bus.on('job', onJob);
      ctx.bus.on('state', onState);
    },
    stop() {
      if (!started || !ctx.bus) return;
      started = false;
      ctx.bus.off('job', onJob);
      ctx.bus.off('state', onState);
    },
    /** Send a test to every channel that is on; returns each channel's result. */
    test() {
      return send({ event: 'test', level: 'info', title: 'Test notification', message: 'Notifications from your printer dashboard work.', tags: ['bell'], priority: 3 }, { force: true });
    },
    status() {
      const s = settings();
      return {
        mac: { available: process.platform === 'darwin', on: process.platform === 'darwin' && s.notifyMac !== false },
        ntfy: { on: !!s.notifyNtfy },
        webhook: { on: !!s.notifyWebhook },
        lastSentAt: last.at,
      };
    },
    handleState,
    handleJob,
  };
}
