/**
 * Printer controls and printing for the local dashboard, through bambu-printer-mcp.
 *
 * On the X2D, bambu-printer-mcp routes controls through Bambu's own plug-in with authorization (raw
 * MQTT commands may be refused), so every button goes through its tools. One MCP client is started
 * on the first button press and closed 10 minutes after the last one. Calls run one at a time,
 * except Stop: cancel_print goes out at once on the same client, so it never waits behind a slow
 * Pause or Resume (bambu-printer-mcp's cancel interrupts the operation still pending there).
 *
 * Tool mapping (bambu-printer-mcp 1.1.108, dist/index.js). The server already has the printer's
 * host, serial and access code from printer.env, so host/bambu_serial/bambu_token are never passed;
 * connection_mode/connection_type are left to the server's default (the X2D's native route).
 *   pause  -> pause_print   {}
 *   resume -> resume_print  {}   re-reads the job file and asks a person only if it can't
 *   stop   -> cancel_print  {}
 *   light  -> set_light     { light: 'chamber_light', mode: 'on' | 'off' | 'flashing' }
 *   speed  -> set_print_speed { mode: 'silent' | 'standard' | 'sport' | 'ludicrous' }   (1..4)
 *   print  -> print_3mf {
 *               three_mf_path,          absolute path of the sliced .3mf / .gcode.3mf
 *               bambu_model,            from printer.env (BAMBU_MODEL), never guessed
 *               plate_index,            ZERO-based: plate 1 -> 0
 *               timelapse,              the printer's own time-lapse (default false)
 *               bed_leveling,           explicit true/false (the dialog's toggle, default on)
 *               auto_match_ams: true    ams "auto" (or none): match filaments to loaded trays
 *             | ams_slots: [n, ...]     ams [0, 3] or "0,3": one absolute tray per used filament
 *             | use_ams: false          ams "external": the external spool of each filament's nozzle
 *             }
 *   The X2D's native route refuses a print without one of the three AMS choices.
 *
 * Confirmations: the server asks a person through MCP elicitation ('elicitation/create', a form with
 * a boolean "confirmed" field) for physical checks: clearing errors, the first print after a clear,
 * resuming a file it couldn't re-read. Pressing a button is not that person's answer. The gate:
 *   - a form that only asks whether the build plate is clear is answered yes during a print the
 *     person sent with the "build plate is empty" tick;
 *   - every other form is declined, and its question goes back to the page (needsConfirm + prompt),
 *     which shows it to the person. Only when the page sends the same request again with the
 *     person's yes (run: confirmed, print: confirmedPrompt) is that same question answered yes, for
 *     that one call;
 *   - a form that arrives when no dashboard call is waiting for it is declined.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readZipFile, parseSliceInfo } from './zip.mjs';

const CONTROL_TIMEOUT_MS = 60 * 1000;
const PRINT_TIMEOUT_MS = 15 * 60 * 1000;
const SLICE_TIMEOUT_MS = 20 * 60 * 1000;
const IDLE_MS = 10 * 60 * 1000;
const PROMPT_TTL_MS = 10 * 60 * 1000; // how long a question shown to the person can be answered

const SPEEDS = { 1: 'silent', 2: 'standard', 3: 'sport', 4: 'ludicrous' };
const SPEED_LABELS = { silent: 'Silent', standard: 'Standard', sport: 'Sport', ludicrous: 'Ludicrous' };

const ACTIONS = {
  pause: { tool: 'pause_print', running: 'Pausing the print…', ok: 'Paused.' },
  resume: { tool: 'resume_print', running: 'Resuming the print…', ok: 'Resumed.' },
  stop: { tool: 'cancel_print', running: 'Stopping the print…', ok: "Stopped. The print can't be resumed." },
  light: { tool: 'set_light' },
  speed: { tool: 'set_print_speed' },
};

const AMS_CHOICE_ERROR = 'Choose Auto, the external spool, or one AMS tray for each filament.';

/** Map a queue job's or the print dialog's `ams` to print_3mf's AMS arguments. */
export function amsArgs(ams) {
  if (Array.isArray(ams)) {
    const slots = ams.map(Number).filter(n => Number.isInteger(n) && n >= 0);
    return slots.length ? { ams_slots: slots } : { auto_match_ams: true };
  }
  const s = String(ams ?? 'auto').trim().toLowerCase();
  if (!s || s === 'auto') return { auto_match_ams: true };
  if (['external', 'ext', 'spool', 'none', 'off', 'no'].includes(s)) return { use_ams: false };
  const slots = s
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (slots.length && slots.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return { ams_slots: slots };
  return { auto_match_ams: true };
}

/**
 * Check an `ams` value sent by the page: "auto", "external", or one absolute tray number per used
 * filament (0-3 AMS A, 4-7 AMS B, …, 128+ AMS HT). -> {ams} (undefined when none was sent) or {error}.
 */
export function parseAmsChoice(value) {
  if (value === undefined || value === null || value === '') return { ams: undefined };
  if (Array.isArray(value)) {
    if (!value.length || value.length > 32) return { error: AMS_CHOICE_ERROR };
    const slots = value.map(v => (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v.trim())) ? Number(v) : NaN));
    if (!slots.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return { error: AMS_CHOICE_ERROR };
    return { ams: slots };
  }
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (s === 'auto' || s === 'external') return { ams: s };
  return { error: AMS_CHOICE_ERROR };
}

/** Absolute tray number -> the label the printer shows: 0 -> "A1", 6 -> "B3", 128 -> "HT-A". */
export function trayLabel(n) {
  const t = Number(n);
  if (!Number.isInteger(t) || t < 0) return String(n);
  if (t === 254 || t === 255) return 'the external spool';
  if (t >= 128) return `HT-${String.fromCharCode(65 + ((t - 128) % 26))}`;
  return `${String.fromCharCode(65 + Math.floor(t / 4))}${(t % 4) + 1}`;
}

/** Speed level (1-4 or a name) -> set_print_speed's mode name, or null. */
export function speedMode(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim().toLowerCase();
  if (SPEEDS[s]) return SPEEDS[s];
  return Object.values(SPEEDS).includes(s) ? s : null;
}

/** Light value (true/false/'on'/'off'/'flashing') -> set_light's mode, or null. */
export function lightMode(value) {
  if (value === true) return 'on';
  if (value === false) return 'off';
  const s = String(value ?? '').trim().toLowerCase();
  if (['on', 'true', '1'].includes(s)) return 'on';
  if (['off', 'false', '0'].includes(s)) return 'off';
  if (s === 'flashing') return 'flashing';
  return null;
}

/** Remove the access code, serial and printer address from text that may reach the browser. */
export function redact(text, printerEnv) {
  let t = String(text ?? '');
  const env = printerEnv || {};
  const swap = (secret, by) => {
    if (secret && String(secret).length >= 4) t = t.split(String(secret)).join(by);
  };
  swap(env.BAMBU_TOKEN, '••••');
  const serial = env.BAMBU_SERIAL;
  if (serial) swap(serial, serial.length < 8 ? '•••' : `${serial.slice(0, 3)}…${serial.slice(-3)}`);
  swap(env.PRINTER_HOST, 'the printer');
  t = t.replace(/(bblp:)[^@\s]+@/gi, '$1••••@');
  return t;
}

/** "#FFFFFFFF", "FFFFFF" -> "#FFFFFF"; anything else -> null. */
function hexColor(value) {
  const s = String(value ?? '').trim().replace(/^#/, '');
  return /^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s) ? `#${s.slice(0, 6).toUpperCase()}` : null;
}

/** A plain colour word for a hex colour: "#FFFFFF" -> "white", "#1A5FD0" -> "blue". */
export function colorName(hex) {
  const h6 = hexColor(hex);
  if (!h6) return null;
  const [r, g, b] = [1, 3, 5].map(i => parseInt(h6.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (l < 0.12) return 'black';
  if (l > 0.9 && s < 0.5) return 'white';
  if (s < 0.15) return l > 0.65 ? 'light grey' : l < 0.35 ? 'dark grey' : 'grey';
  let hue = 0;
  if (max === r) hue = ((g - b) / d) % 6;
  else if (max === g) hue = (b - r) / d + 2;
  else hue = (r - g) / d + 4;
  hue = (hue * 60 + 360) % 360;
  if (hue >= 15 && hue < 50 && l < 0.4) return 'brown';
  if (hue >= 25 && hue < 65 && l > 0.7 && s < 0.6) return 'beige';
  if (hue < 15 || hue >= 345) return 'red';
  if (hue < 40) return 'orange';
  if (hue < 70) return 'yellow';
  if (hue < 165) return 'green';
  if (hue < 195) return 'teal';
  if (hue < 255) return 'blue';
  if (hue < 290) return 'purple';
  return 'pink';
}

const joinAnd = list => (list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

/**
 * bambu-printer-mcp's "Could not auto-match AMS slots: [...]" as a sentence that names the missing
 * filaments. `filaments` are the plate's filaments from slice_info.config ({id, type, color}; id is
 * the 1-based filament number, filament_position in the MCP's list is 0-based).
 */
export function autoMatchSentence(json, filaments = []) {
  let missing = [];
  try {
    missing = JSON.parse(json);
  } catch {}
  if (!Array.isArray(missing)) missing = [];
  const names = missing
    .filter(m => m && typeof m === 'object')
    .map(m => {
      const n = Number(m.filament_position) + 1;
      const f = (Array.isArray(filaments) ? filaments : []).find(x => x && Number(x.id) === n) || null;
      const type = (f && f.type) || null;
      const hex = hexColor(m.required_color) || hexColor(f && f.color);
      const colour = hex ? colorName(hex) : null;
      if (type && hex) return `${colour} ${type} (${hex})`;
      if (type) return type;
      if (hex) return Number.isFinite(n) ? `filament ${n} in ${colour} (${hex})` : `a ${colour} filament (${hex})`;
      return Number.isFinite(n) ? `filament ${n}` : 'a filament';
    });
  const fix = `in the AMS, or choose a tray or the external spool under Filament, then try again.`;
  if (!names.length) return `No AMS tray holds the filament this plate was sliced for. Load it ${fix}`;
  return `No AMS tray holds ${joinAnd(names)}, which this plate needs. Load ${names.length > 1 ? 'them' : 'it'} ${fix}`;
}

/** Turn a tool's error text into one plain sentence. `filaments`: the plate's filaments, for AMS errors. */
export function plainError(text, { filaments } = {}) {
  let t = String(text ?? '').trim().replace(/^Error:\s*/i, '');
  const auto = t.match(/Could not auto-match AMS slots:\s*(\[[\s\S]*\])/);
  if (auto) return autoMatchSentence(auto[1], filaments);
  if (/Could not auto-match AMS slots/i.test(t)) return autoMatchSentence('[]', filaments);
  if (/ams_slots must supply exactly one physical tray per used filament/i.test(t)) return 'Choose one AMS tray for each filament this plate uses.';
  const mat = t.match(/Reported material (\S+) in slot (\d+) contradicts declared ([^\s.]+)/i);
  if (mat) return `Tray ${trayLabel(mat[2])} holds ${mat[1]}, but this plate was sliced for ${mat[3]}. Choose a tray with ${mat[3]}, or load it.`;
  if (/External spool for filament position \d+ is ambiguous/i.test(t)) {
    return "This file doesn't say which nozzle each filament uses, so the external spool can't be picked. Choose AMS trays, or slice the file again.";
  }
  if (/result=-26\b/.test(t)) return 'The printer refused the print because it is not in LAN Only + Developer Mode.';
  if (/dispatch is uncertain|may have accepted/i.test(t)) {
    return "The printer may have started this job. Check the printer before trying again, so it doesn't print twice.";
  }
  if (/timed out after/i.test(t)) return "The printer didn't answer in time. Check the printer before trying again.";
  if (/bambu-printer-mcp is not installed|Cannot find module|ENOENT.*index\.js/i.test(t)) {
    return "The printer tools aren't installed. Run `node ~/.vibe-engineering/bin/vibe.mjs install` first.";
  }
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|could not be reached|not reachable/i.test(t)) return "The printer couldn't be reached on the network.";
  if (/^server exited/i.test(t)) return 'The printer tools stopped unexpectedly. Try again in a moment.';
  if (/Hardware safety confirmation was declined/i.test(t)) return "The printer tools asked for a check the dashboard can't confirm for you. Nothing was sent to the printer.";
  t = t.split('\n').find(line => line.trim()) || 'The printer tools reported an error.';
  t = t.trim();
  if (t.length > 300) t = t.slice(0, 297).trimEnd() + '…';
  if (!/[.!?…]$/.test(t)) t += '.';
  return t[0].toUpperCase() + t.slice(1);
}

/**
 * True when a confirmation question asks only whether the build plate is clear, nothing about
 * nozzles, filament, temperatures, errors or anything else a person must look at.
 */
export function asksOnlyPlateClear(message) {
  const t = String(message || '').toLowerCase();
  if (!t.trim()) return false;
  if (!/\b(build ?plate|print ?plate|plate|print bed|bed)\b/.test(t)) return false;
  if (!/\b(clear|empty|free|removed|nothing (is )?(left )?on)\b/.test(t)) return false;
  return !/nozzle|filament|spool|material|hotend|extruder|error|fault|hms|heat|temperat|°|resolve|calibrat|door|lid|cover|chamber|firmware|sha-?256|reheat|moves|toolhead/.test(t);
}

/**
 * The part of a confirmation question that must match for the person's yes to count: the question
 * itself (up to the first "?") and its last sentence (the check it asks for). Details in between,
 * such as a network error text, may differ between the first try and the re-sent request.
 */
export function promptKey(message) {
  const t = String(message || '').replace(/\s+/g, ' ').trim();
  const q = t.indexOf('?');
  if (q < 0) return t;
  const rest = t.slice(q + 1).trim();
  const sentences = rest ? rest.split(/(?<=[.!?])\s+/).filter(Boolean) : [];
  return `${t.slice(0, q + 1)} | ${sentences.length ? sentences[sentences.length - 1] : ''}`;
}

/**
 * createControl(ctx, opts)
 *   opts.command   {command, args, env} to start instead of bambu-printer-mcp (tests); ctx.controlCommand works too
 *                  (an object, or a function returning one)
 *   opts.timeouts  {control, print, start} in ms (tests)
 *   opts.idleMs    close the client this long after the last call (default 10 minutes)
 */
export function createControl(ctx, opts = {}) {
  const vibe = ctx.vibe;
  const timeouts = { control: CONTROL_TIMEOUT_MS, print: PRINT_TIMEOUT_MS, slice: SLICE_TIMEOUT_MS, start: 60000, ...(opts.timeouts || {}) };
  const idleMs = opts.idleMs ?? IDLE_MS;
  const printerEnv = () => ctx.printerEnv || {};
  const log = msg => {
    try {
      (ctx.log || (() => {}))(`control: ${redact(msg, printerEnv())}`);
    } catch {}
  };
  const emit = (event, payload) => {
    try {
      if (ctx.bus) ctx.bus.emit(event, payload);
    } catch {}
  };
  const say = text => redact(text, printerEnv());

  let client = null;
  let starting = null;
  let idleTimer = null;
  let queue = Promise.resolve(); // calls run one at a time (Stop excepted)
  let queued = 0; // calls on the queue that haven't finished
  let printing = false;
  let slicing = null; // the name being sliced
  const sliceClients = new Set();
  const retired = new Set(); // clients replaced after a timeout, closed once their last call ends
  const inflight = new Set(); // {id, action, confirmed, plateConfirmed, client, requestId, prompt}
  const asked = new Map(); // action -> Map(promptKey -> expiry): questions shown to the person
  let stopped = false;

  // --- the MCP client ----------------------------------------------------------

  /** McpClient that answers the server's confirmation forms through the gate below. */
  class ControlClient extends vibe.McpClient {
    constructor(spec) {
      super(spec);
      // Declare elicitation support so the server asks instead of failing; answers go through gate().
      this.interactive = true;
    }

    async answerElicitation(msg) {
      let result = { action: 'decline' };
      try {
        result = gate(this, msg);
      } catch (e) {
        log(`declined a confirmation request: ${e.message}`);
      }
      this.send({ jsonrpc: '2.0', id: msg.id, result });
    }

    send(msg) {
      try {
        super.send(msg);
      } catch (e) {
        log(`could not write to the printer tools: ${e.message}`);
      }
    }
  }

  function rememberAsked(action, key) {
    const now = Date.now();
    let m = asked.get(action);
    if (!m) asked.set(action, (m = new Map()));
    for (const [k, until] of m) if (until <= now) m.delete(k);
    m.set(key, now + PROMPT_TTL_MS);
  }

  function takeAsked(action, key) {
    const m = asked.get(action);
    const until = m && m.get(key);
    if (!until) return false;
    m.delete(key);
    return until > Date.now();
  }

  /** The dashboard call a form belongs to. stdio carries no link between a form and its request. */
  function callFor(c) {
    const live = [...inflight].filter(r => r.client === c && c.pending.has(r.requestId));
    if (live.length === 1) return live[0];
    // Only Stop runs beside another call, and cancel_print never asks (bambu-printer-mcp 1.1.108).
    const others = live.filter(r => r.action !== 'stop');
    return others.length === 1 ? others[0] : null;
  }

  /** Decide a confirmation form (see the header): accept, decline, or decline and ask the person. */
  function gate(c, msg) {
    const p = msg.params || {};
    const message = String(p.message || '');
    const rec = callFor(c);
    if (!rec) {
      log('declined a confirmation request: no dashboard call is waiting for it');
      return { action: 'decline' };
    }
    const props = (p.requestedSchema || {}).properties || {};
    const content = {};
    let confirms = false;
    const model = String(printerEnv().BAMBU_MODEL || '').toLowerCase();
    for (const [key, s] of Object.entries(props)) {
      const options = Array.isArray(s.oneOf) ? s.oneOf.map(o => o.const) : Array.isArray(s.enum) ? s.enum : null;
      if (s.type === 'boolean') {
        content[key] = true;
        confirms = true;
      } else if (options && model && options.map(o => String(o).toLowerCase()).includes(model) && /model/i.test(key)) {
        // A choice with one right answer that isn't a physical check: the printer model in printer.env.
        content[key] = options.find(o => String(o).toLowerCase() === model);
      } else {
        log(`declined a confirmation request: it asks for "${key}", which the dashboard can't answer`);
        return { action: 'decline' };
      }
    }
    if (!confirms) {
      log(`answered the printer model from printer.env for ${rec.action}`);
      return { action: 'accept', content };
    }
    const key = promptKey(message);
    if (rec.plateConfirmed && asksOnlyPlateClear(message)) {
      emit('action', { id: rec.id, action: rec.action, status: 'running', message: 'The printer tools asked whether the build plate is clear. You ticked that it is empty, so the answer was yes.' });
      log(`answered yes to a build-plate question for ${rec.action}: the person ticked the box`);
      return { action: 'accept', content };
    }
    if (rec.confirmed && takeAsked(rec.action, key)) {
      emit('action', { id: rec.id, action: rec.action, status: 'running', message: 'You confirmed the printer tools’ check.' });
      log(`accepted a confirmation request for ${rec.action}: the person confirmed it on the page`);
      return { action: 'accept', content };
    }
    rememberAsked(rec.action, key);
    if (!rec.prompt) rec.prompt = message || 'The printer tools ask a person to check the printer before this goes ahead.';
    log(`declined a confirmation request for ${rec.action}: the person is asked first`);
    return { action: 'decline' };
  }

  function commandSpec() {
    const c = opts.command || ctx.controlCommand;
    if (typeof c === 'function') return c();
    if (c) return c;
    return vibe.bambuServerCommand(ctx.cfg || vibe.loadConfig());
  }

  // The printer-tools process reads printer.env when it starts: restart it after `configure` changes the printer.
  const envKey = () => {
    const e = printerEnv();
    return [e.PRINTER_HOST, e.BAMBU_SERIAL, e.BAMBU_TOKEN, e.BAMBU_MODEL].map(v => String(v || '')).join('\n');
  };
  let clientEnv = null;

  async function getClient() {
    if (stopped) throw new Error('The controls are shutting down.');
    if (client && clientEnv !== null && clientEnv !== envKey()) retire(client, 'the printer settings changed');
    if (client) return client;
    if (starting) return starting;
    starting = (async () => {
      const spec = commandSpec();
      const c = new ControlClient(spec);
      const ready = c.start(timeouts.start); // spawns synchronously
      c.proc.stdin.on('error', () => {}); // a server that died must not crash the dashboard (EPIPE)
      try {
        await ready;
      } catch (e) {
        try {
          c.close();
        } catch {}
        throw e;
      }
      c.proc.on('exit', () => {
        if (client === c) client = null;
        retired.delete(c);
      });
      client = c;
      clientEnv = envKey();
      log('started the printer tools');
      return c;
    })();
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  function shut(c, reason) {
    retired.delete(c);
    try {
      c.close();
    } catch {}
    if (reason) log(`closed the printer tools (${reason})`);
  }

  function closeClient(reason) {
    clearTimeout(idleTimer);
    idleTimer = null;
    const c = client;
    client = null;
    if (c) shut(c, reason);
  }

  /**
   * A call timed out and may still be running in the server: new calls get a fresh server, so
   * nothing stale can finish later. Calls still waiting on the old one (a Stop) may finish first.
   */
  function retire(c, reason) {
    if (client === c) {
      client = null;
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (c.pending.size === 0) shut(c, reason);
    else {
      retired.add(c);
      log(`replacing the printer tools (${reason}) once the calls still waiting on them end`);
    }
  }

  function touchIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (client && client.pending.size) touchIdle();
      else closeClient('idle');
    }, idleMs);
    idleTimer.unref();
  }

  /** One tool call on the shared client; `rec` lets the confirmation gate tie forms to it. */
  async function invoke(tool, args, timeoutMs, rec) {
    const c = await getClient();
    const requestId = c.nextId; // McpClient.request takes this id next
    if (rec) {
      rec.client = c;
      rec.requestId = requestId;
      inflight.add(rec);
    }
    try {
      return await c.callTool(tool, args, timeoutMs);
    } catch (e) {
      if (/timed out/i.test(e.message)) retire(c, 'a call timed out');
      throw e;
    } finally {
      if (rec) inflight.delete(rec);
      if (retired.has(c) && c.pending.size === 0) shut(c, 'a call timed out');
      touchIdle();
    }
  }

  /** Run one tool call after the calls before it; `jump` (Stop) sends it at once instead. */
  function call(tool, args, { timeoutMs, action, id, rec, jump }) {
    if (jump) return invoke(tool, args, timeoutMs, rec);
    if (queued > 0) emit('action', { id, action, status: 'running', message: 'Waiting for the previous printer command to finish…' });
    queued += 1;
    const run = () => invoke(tool, args, timeoutMs, rec).finally(() => (queued -= 1));
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }

  const newActionId = () => 'a' + crypto.randomBytes(5).toString('hex');

  /** The printer tools asked a question the person must answer first: send it to the page. */
  function needsConfirm(rec) {
    const prompt = say(String(rec.prompt).replace(/\s+/g, ' ').trim().slice(0, 1500));
    emit('action', { id: rec.id, action: rec.action, status: 'confirm', message: prompt });
    log(`${rec.action} waits for the person to confirm the printer tools' check`);
    return { ok: false, needsConfirm: true, prompt, message: prompt, result: null };
  }

  /**
   * Call a tool and report it as an 'action' with a start and an end.
   *   confirmed       the person said yes to the question this call asked before (see the header)
   *   plateConfirmed  the person ticked "The build plate is empty" for this call
   *   jump            don't wait behind other calls (Stop)
   *   explain         turns the tool's error text into a sentence (default plainError)
   */
  async function perform({ action, tool, args, timeoutMs, running, ok, confirmed, plateConfirmed, jump, explain = plainError }) {
    const id = newActionId();
    emit('action', { id, action, status: 'running', message: say(running) });
    const rec = { id, action, confirmed: confirmed === true, plateConfirmed: plateConfirmed === true, prompt: null, client: null, requestId: null };
    let result;
    try {
      result = await call(tool, args, { timeoutMs, action, id, rec, jump });
    } catch (e) {
      if (rec.prompt) return needsConfirm(rec);
      const message = say(explain(e.message));
      log(`${tool} failed: ${e.message}`);
      emit('action', { id, action, status: 'error', message });
      return { ok: false, message, result: null };
    }
    if (result && result.isError) {
      if (rec.prompt) return needsConfirm(rec);
      const text = vibe.toolText(result) || (result.structuredContent && result.structuredContent.message) || '';
      const message = say(explain(text));
      log(`${tool} refused: ${text.slice(0, 500)}`);
      emit('action', { id, action, status: 'error', message });
      return { ok: false, message, result };
    }
    emit('action', { id, action, status: 'ok', message: say(ok) });
    return { ok: true, message: say(ok), result, id };
  }

  const answer = r => (r.needsConfirm ? { ok: false, needsConfirm: true, prompt: r.prompt, message: r.message } : { ok: r.ok, message: r.message });

  // --- controls -------------------------------------------------------------------

  /**
   * run({action, value, confirmed})
   *   confirmed: Stop needs it (a stopped print can't be resumed). For every control it is also the
   *   person's yes to the printer tools' question the previous try returned (needsConfirm).
   */
  async function run({ action, value, confirmed } = {}) {
    const def = ACTIONS[action];
    if (!def) return { ok: false, message: "That control isn't available." };
    if (action === 'stop' && confirmed !== true) {
      return { ok: false, message: "Confirm the stop first: a stopped print can't be resumed." };
    }
    let args = {};
    let running = def.running;
    let ok = def.ok;
    if (action === 'light') {
      const mode = lightMode(value);
      if (!mode) return { ok: false, message: 'Choose on or off for the light.' };
      args = { light: 'chamber_light', mode };
      running = mode === 'flashing' ? 'Setting the chamber light to flash…' : `Turning the chamber light ${mode}…`;
      ok = mode === 'flashing' ? 'Chamber light flashing.' : `Chamber light ${mode}.`;
    } else if (action === 'speed') {
      const mode = speedMode(value);
      if (!mode) return { ok: false, message: 'Choose Silent, Standard, Sport or Ludicrous.' };
      args = { mode };
      running = `Setting the speed to ${SPEED_LABELS[mode]}…`;
      ok = `Speed set to ${SPEED_LABELS[mode]}.`;
    }
    const r = await perform({ action, tool: def.tool, args, timeoutMs: timeouts.control, running, ok, confirmed: confirmed === true, jump: action === 'stop' });
    return answer(r);
  }

  // --- printing -----------------------------------------------------------------

  function workspaceReal() {
    try {
      return fs.realpathSync(ctx.workspace);
    } catch {
      return path.resolve(ctx.workspace);
    }
  }

  /** The real path of a printable file inside the workspace, or an error sentence. */
  function checkPrintPath(file) {
    if (!file || typeof file !== 'string') return { error: 'Choose a sliced file to print.' };
    if (!/\.3mf$/i.test(file)) return { error: 'Only sliced .3mf or .gcode.3mf files can be printed from here.' };
    let real;
    try {
      real = fs.realpathSync(path.resolve(ctx.workspace, file));
    } catch {
      return { error: "That file isn't there any more." };
    }
    const ws = workspaceReal();
    if (!real.startsWith(ws + path.sep)) return { error: 'Only files inside the Vibe Engineering workspace can be printed from here.' };
    try {
      if (!fs.statSync(real).isFile()) return { error: "That isn't a file." };
    } catch {
      return { error: "That file isn't there any more." };
    }
    if (!/\.3mf$/i.test(real)) return { error: 'Only sliced .3mf or .gcode.3mf files can be printed from here.' };
    return { path: real };
  }

  /** The filaments one plate of a sliced file uses ({id, type, color}), or [] when it doesn't say. */
  function plateFilaments(file, plateNo) {
    try {
      const zip = readZipFile(file);
      if (!zip.has('Metadata/slice_info.config')) return [];
      const info = parseSliceInfo(zip.read('Metadata/slice_info.config', { maxBytes: 4 * 1024 * 1024 }).toString('utf8'));
      const plate = info.plates.find(p => p.index === plateNo);
      return plate ? plate.filaments : [];
    } catch {
      return [];
    }
  }

  const fileLabel = file =>
    path
      .basename(String(file))
      .replace(/\.gcode\.3mf$/i, '')
      .replace(/\.3mf$/i, '');

  /**
   * print({path, plate, timelapse, bedLeveling, plateConfirmed, queueId, ams, confirmedPrompt})
   *   ams              "auto" | "external" | [absolute tray per used filament]; a queue job keeps its
   *                    own choice unless one is given
   *   confirmedPrompt  the person's yes to the printer tools' question the previous try returned
   */
  async function print({ path: file, plate, timelapse, bedLeveling, plateConfirmed, queueId, ams: amsChoice, confirmedPrompt } = {}) {
    if (plateConfirmed !== true) return { ok: false, message: 'Check that the build plate is empty and tick the box first.' };
    const choice = parseAmsChoice(amsChoice);
    if (choice.error) return { ok: false, message: choice.error };
    if (printing) return { ok: false, message: 'A print is already being sent to the printer. Wait for it to finish.' };
    const model = String(printerEnv().BAMBU_MODEL || '').trim().toLowerCase();
    if (!model) return { ok: false, message: "The printer isn't set up yet. Run `node ~/.vibe-engineering/bin/vibe.mjs configure` first." };

    let name;
    let ams = choice.ams ?? 'auto';
    const qFile = path.join(ctx.workspace, 'queue.json');
    if (queueId) {
      let job;
      try {
        job = vibe.findJob(vibe.loadQueue(qFile), queueId);
      } catch (e) {
        return { ok: false, message: plainError(e.message) };
      }
      if (job.status !== 'queued') return { ok: false, message: `That queue job is ${job.status}, not waiting to print.` };
      file = job.file;
      if (plate === undefined || plate === null || plate === '') plate = job.plate;
      if (choice.ams === undefined) ams = job.ams || 'auto';
      name = job.name;
    }
    const checked = checkPrintPath(file);
    if (checked.error) return { ok: false, message: checked.error };
    const plateNo = plate === undefined || plate === null || plate === '' ? 1 : Number(plate);
    if (!Number.isInteger(plateNo) || plateNo < 1) return { ok: false, message: 'Choose a plate: plate numbers start at 1.' };
    name = name || fileLabel(checked.path);

    const args = {
      three_mf_path: checked.path,
      bambu_model: model,
      plate_index: plateNo - 1,
      timelapse: timelapse === true,
      bed_leveling: bedLeveling !== false,
      ...amsArgs(ams),
    };
    printing = true;
    let r;
    try {
      r = await perform({
        action: 'print',
        tool: 'print_3mf',
        args,
        timeoutMs: timeouts.print,
        running: `Sending ${name} to the printer…`,
        ok: `The printer accepted ${name}.`,
        plateConfirmed: true,
        confirmed: confirmedPrompt === true,
        explain: text => plainError(text, { filaments: plateFilaments(checked.path, plateNo) }),
      });
    } finally {
      printing = false;
    }
    if (r.ok && queueId) {
      try {
        const q = vibe.loadQueue(qFile); // fresh: the queue may have changed during the upload
        vibe.queueStart(q, queueId);
        vibe.saveQueue(qFile, q);
        emit('refresh');
      } catch (e) {
        log(`printed, but could not mark the queue job: ${e.message}`);
        return { ok: true, message: `${r.message} The queue couldn't be updated: ${plainError(e.message)}` };
      }
    }
    return answer(r);
  }

  // --- slicing ------------------------------------------------------------------

  /** The real path of a model to slice (.3mf or .stl) inside the workspace, or an error sentence. */
  function checkSlicePath(file) {
    if (!file || typeof file !== 'string') return { error: 'Choose a model to slice.' };
    let real;
    try {
      real = fs.realpathSync(path.resolve(ctx.workspace, file));
    } catch {
      return { error: "That file isn't there any more." };
    }
    if (!real.startsWith(workspaceReal() + path.sep)) return { error: 'Only files inside the Vibe Engineering workspace can be sliced from here.' };
    if (!/\.(3mf|stl)$/i.test(real)) return { error: 'Only .3mf and .stl models can be sliced from here.' };
    try {
      if (!fs.statSync(real).isFile()) return { error: "That isn't a file." };
    } catch {
      return { error: "That file isn't there any more." };
    }
    return { path: real };
  }

  /**
   * Slice a model with Bambu Studio (bambu-printer-mcp's slice_stl) for the printer in printer.env and
   * copy the result into <workspace>/sliced/<name>.gcode.3mf. A project 3MF (MakerWorld download) keeps
   * its own plates and process settings; custom G-code from someone else's profile is stripped.
   * Uses its own MCP client, so a slice never blocks Pause or Stop. Confirmation forms are declined.
   */
  async function slice({ path: file, name } = {}) {
    if (slicing) return { ok: false, message: `${slicing} is still being sliced. Wait for it to finish.` };
    const model = String(printerEnv().BAMBU_MODEL || '').trim().toLowerCase();
    if (!model) return { ok: false, message: "The printer isn't set up yet. Run `node ~/.vibe-engineering/bin/vibe.mjs configure` first." };
    const checked = checkSlicePath(file);
    if (checked.error) return { ok: false, message: checked.error };
    const label = String(name || '').trim() || fileLabel(checked.path).replace(/\.stl$/i, '');
    const is3mf = /\.3mf$/i.test(checked.path);
    const args = {
      stl_path: checked.path,
      bambu_model: model,
      ensure_on_bed: true,
      ...(is3mf ? { uptodate: true, skip_modified_gcodes: true, slice_plate: 0 } : {}),
    };
    const id = newActionId();
    emit('action', { id, action: 'slice', status: 'running', message: say(`Slicing ${label} for your printer… This can take a few minutes.`) });
    slicing = label;
    let c = null;
    try {
      c = new vibe.McpClient({ ...commandSpec(), interactive: false });
      sliceClients.add(c);
      const ready = c.start(timeouts.start);
      c.proc?.stdin?.on?.('error', () => {});
      await ready;
      const res = await c.callTool('slice_stl', args, timeouts.slice);
      const text = vibe.toolText(res) || '';
      const sc = (res && res.structuredContent) || {};
      if (res && res.isError) {
        const message = say(plainError((sc.slicer_report && sc.slicer_report.message) || text));
        log(`slice_stl refused: ${text.slice(0, 500)}`);
        emit('action', { id, action: 'slice', status: 'error', message });
        return { ok: false, message };
      }
      // slice_stl returns {path, slicer_result, ...}; older versions gave output_path or only the text.
      const j = vibe.toolJson(res) || {};
      const m = text.match(/(\/[^\n"']+?\.(?:gcode\.)?3mf)\b/);
      const out = [j.path, j.output_path, sc.path, sc.output_path, m && m[1]].find(p => typeof p === 'string' && p && fs.existsSync(p));
      if (!out || !fs.existsSync(out)) {
        const message = 'The slicer finished but no sliced file came back.';
        emit('action', { id, action: 'slice', status: 'error', message });
        return { ok: false, message };
      }
      const slicedDir = path.join(workspaceReal(), 'sliced');
      fs.mkdirSync(slicedDir, { recursive: true });
      const safe = label.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/^\.+/, '').slice(0, 120) || 'model';
      // Never replace an earlier slice: a queued job may point at it.
      let dest = path.join(slicedDir, `${safe}.gcode.3mf`);
      for (let n = 2; fs.existsSync(dest) && n < 1000; n++) dest = path.join(slicedDir, `${safe} (${n}).gcode.3mf`);
      if (path.resolve(out) !== dest) fs.copyFileSync(out, dest, fs.constants.COPYFILE_EXCL);
      const warn = sc.slicer_report && sc.slicer_report.message && !/^ok\b/i.test(sc.slicer_report.message) ? ` ${say(sc.slicer_report.message)}` : '';
      const message = say(`${label} is sliced and ready to print.`) + warn;
      emit('action', { id, action: 'slice', status: 'ok', message });
      emit('refresh');
      return { ok: true, message, path: dest };
    } catch (e) {
      const message = say(plainError(e.message));
      log(`slice_stl failed: ${e.message}`);
      emit('action', { id, action: 'slice', status: 'error', message });
      return { ok: false, message };
    } finally {
      slicing = null;
      if (c) {
        sliceClients.delete(c);
        try {
          c.close();
        } catch {}
      }
    }
  }

  function stop() {
    stopped = true;
    inflight.clear();
    asked.clear();
    closeClient('shutting down');
    for (const c of [...retired]) shut(c);
    for (const c of sliceClients) {
      try {
        c.close();
      } catch {}
    }
    sliceClients.clear();
  }

  return { run, print, slice, stop };
}
