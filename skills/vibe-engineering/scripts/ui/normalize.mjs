/**
 * Pure helpers that turn Bambu Lab MQTT reports into the dashboard's view model.
 *
 * mergeReport() keeps one merged copy of everything the printer has said ({print, info}), because
 * P1/A1 printers send only what changed. buildViewModel() reads that copy and returns the shape the
 * web page draws (see SPEC "View model"). Handles the X2D/H2D dual-nozzle packed format and the
 * classic single-nozzle reports (X1C, P1S, A1).
 *
 * No imports, no I/O: unit-tested in tests/ui-normalize.test.mjs.
 */

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const round = v => (v === null ? null : Math.round(v));

/** Stage codes (`stg_cur`) as Bambu's apps name them. */
export const STAGE_NAMES = {
  0: 'Printing',
  1: 'Auto bed leveling',
  2: 'Heatbed preheating',
  3: 'Vibration compensation',
  4: 'Changing filament',
  5: 'M400 pause',
  6: 'Paused (filament runout)',
  7: 'Heating hotend',
  8: 'Calibrating extrusion',
  9: 'Scanning bed surface',
  10: 'Inspecting first layer',
  11: 'Identifying build plate type',
  12: 'Calibrating micro lidar',
  13: 'Homing toolhead',
  14: 'Cleaning nozzle tip',
  15: 'Checking extruder temperature',
  16: 'Paused by the user',
  17: 'Paused: front cover falling',
  18: 'Calibrating the micro lidar',
  19: 'Calibrating extrusion flow',
  20: 'Paused: nozzle temperature malfunction',
  21: 'Paused: heat bed temperature malfunction',
  22: 'Filament unloading',
  23: 'Paused: skipped step',
  24: 'Filament loading',
  25: 'Calibrating motor noise',
  26: 'Paused: AMS lost',
  27: 'Paused: low speed of the heatbreak fan',
  28: 'Paused: chamber temperature control error',
  29: 'Cooling chamber',
  30: 'Paused by the G-code',
  31: 'Motor noise showoff',
  32: 'Paused: nozzle filament covered',
  33: 'Paused: cutter error',
  34: 'Paused: first layer error',
  35: 'Paused: nozzle clog',
  // Newer firmware (the X2D on 01.03, H2-series printers); numbers as Bambu Studio reads them.
  36: 'Measuring motion precision',
  37: 'Improving motion precision',
  38: 'Measuring motion accuracy',
  39: 'Calibrating the nozzle offset',
  40: 'Leveling the bed while hot',
  41: 'Checking the quick-release lever',
  42: 'Checking the door and top cover',
  43: 'Calibrating the laser',
  44: 'Checking the platform',
  45: 'Locating the overhead camera',
  46: 'Calibrating the overhead camera',
  47: 'Leveling the bed (step 1)',
  48: 'Leveling the bed (step 2)',
  49: 'Heating the chamber',
  50: 'Adjusting the bed temperature',
  51: 'Printing calibration lines',
  52: 'Checking the filament',
  53: 'Calibrating the live-view camera',
  54: 'Waiting for the bed to heat up',
  55: 'Checking the filament position',
  56: 'Calibrating the cutting module',
  57: 'Measuring the surface',
  58: 'Warming up for the first layer',
  59: 'Homing the blade holder',
  60: 'Calibrating the camera offset',
  61: 'Calibrating the blade holder',
  62: 'Testing the hotend changer',
  63: 'Waiting for the chamber temperature to settle',
  64: 'Preparing the hotend',
  65: 'Calibrating clump detection',
  66: 'Cleaning the chamber air',
  67: 'Measuring the rotary attachment',
  68: 'Moving to the purge chute',
  69: 'Cooling the nozzle',
  70: 'Moving to the middle of the bed',
  71: 'Arc fitting',
  72: 'Detecting the hotend type',
  73: 'Checking the build plate is aligned',
  74: 'Checking the bed for objects',
  75: 'Checking under the bed for objects',
  76: 'Priming the nozzle',
  77: 'Preparing the AMS',
};

const CANCELLED_CODE = 50348044; // 0x0300400C: the printer says the person stopped the print
const CANCELLED_SHORT = 0x400c; // the same code in mc_print_error_code, without the module (16396)

/**
 * True when the printer's error code says the person stopped the print: 50348044 (0x0300400C) in
 * print_error or fail_reason, or 16396 (0x400C, the code without its module) in mc_print_error_code.
 */
export function isCancelCode(p) {
  for (const k of ['mc_print_error_code', 'print_error', 'fail_reason']) {
    const v = p && p[k];
    if (v === undefined || v === null || v === '') continue;
    if (Number(v) === CANCELLED_CODE) return true;
    if (k === 'mc_print_error_code' && Number(v) === CANCELLED_SHORT) return true;
    if (String(v).toUpperCase().replace(/^0X/, '').padStart(8, '0') === '0300400C') return true;
  }
  return false;
}

const SPEED_NAMES = { 1: 'Silent', 2: 'Standard', 3: 'Sport', 4: 'Ludicrous' };
const AMS_TYPES = { 1: 'AMS', 2: 'AMS lite', 3: 'AMS 2 Pro', 4: 'AMS HT' };
const MODEL_NAMES = {
  x1c: 'X1 Carbon', x1e: 'X1E', p1s: 'P1S', p1p: 'P1P', p2s: 'P2S', a1: 'A1', a1mini: 'A1 mini',
  h2d: 'H2D', h2dpro: 'H2D Pro', h2s: 'H2S', h2c: 'H2C', x2d: 'X2D',
};
const LETTERS = 'ABCDEFGHIJKLMNOP';

/** Packed X2D/H2D temperature: low 16 bits = current, high 16 bits = target. Plain numbers unpack to {n, 0}. */
export function unpackTemp(n) {
  const v = num(n);
  if (v === null) return { current: null, target: null };
  const u = Math.trunc(v) >>> 0;
  return { current: u & 0xffff, target: (u >>> 16) & 0xffff };
}

export function speedName(level) {
  return SPEED_NAMES[num(level)] || null;
}

export function stageName(code) {
  const c = num(code);
  if (c === null || c < 0 || c === 255) return null;
  return STAGE_NAMES[c] || `Stage ${c}`;
}

/** 0 -> "AMS-A"; AMS HT units (ids 128+) -> "HT-A". */
export function unitLabel(index) {
  const i = num(index) ?? 0;
  return i >= 128 ? `HT-${LETTERS[i - 128] || i - 128}` : `AMS-${LETTERS[i] || i}`;
}

/** (0, 2) -> "A3"; an AMS HT unit has one tray, labelled like the unit ("HT-A"). */
export function trayLabel(unitIndex, trayId) {
  const i = num(unitIndex) ?? 0;
  if (i >= 128) return `HT-${LETTERS[i - 128] || i - 128}`;
  return `${LETTERS[i] || i}${(num(trayId) ?? 0) + 1}`;
}

/** "FFFFFFFF" (RRGGBBAA) or "FFFFFF" -> "#FFFFFF"; anything else -> null. */
export function colorFromHex(rrggbbaa) {
  const s = String(rrggbbaa ?? '').trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s)) return null;
  return `#${s.slice(0, 6).toUpperCase()}`;
}

/** "Desk Organizer.gcode.3mf" -> "Desk Organizer". */
export function jobNameOf(print) {
  const raw = String((print && print.subtask_name) || '').trim();
  if (!raw) return null;
  // bambu-printer-mcp uploads every job as "checked-<uuid>-<name>"; people only want <name>.
  const name = raw.split(/[\\/]/).pop()
    .replace(/^checked-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '')
    .replace(/(\.gcode)?\.3mf$/i, '').replace(/\.gcode$/i, '').trim();
  return name || raw;
}

/** The plate number of the running job (plate_idx, plate_id, or "/data/Metadata/plate_2.gcode"). */
export function plateOf(print) {
  if (!print) return null;
  for (const k of ['plate_idx', 'plate_id']) {
    const n = num(print[k]);
    if (n !== null && n > 0) return n;
  }
  const m = String(print.gcode_file || print.file || '').match(/plate_(\d+)\.gcode/i);
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------------------
// Merging reports
// ---------------------------------------------------------------------------

const hasId = v => isObj(v) && v.id !== undefined && v.id !== null;

function mergeArray(prev, next) {
  // Lists of objects with an `id` (extruders, fans, external spools...) merge item by item;
  // anything else (hms, lights_report, stg) is replaced. AMS units and trays have their own rule.
  if (!Array.isArray(prev) || !next.length || !next.every(hasId) || !prev.every(hasId)) return next.map(v => clone(v));
  const out = prev.slice();
  for (const item of next) {
    const i = out.findIndex(p => String(p.id) === String(item.id));
    if (i >= 0) out[i] = mergeValue(out[i], item);
    else out.push(clone(item));
  }
  return out;
}

function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (isObj(v)) {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = clone(x);
    return o;
  }
  return v;
}

/** `rule` is a function that merges this value itself, or an object of rules for its keys. */
function mergeValue(prev, next, rule) {
  if (typeof rule === 'function') return rule(prev, next);
  if (Array.isArray(next)) return mergeArray(prev, next);
  if (isObj(next)) {
    const out = isObj(prev) ? { ...prev } : {};
    for (const [k, v] of Object.entries(next)) out[k] = mergeValue(out[k], v, isObj(rule) ? rule[k] : undefined);
    return out;
  }
  return next;
}

/** Replace the items a list names (matched by id) with fresh copies; keep the ones it doesn't name. */
function replaceById(prev, next) {
  if (!Array.isArray(prev) || !next.length || !next.every(hasId) || !prev.every(hasId)) return clone(next);
  const out = prev.slice();
  for (const item of next) {
    const i = out.findIndex(p => String(p.id) === String(item.id));
    if (i >= 0) out[i] = clone(item);
    else out.push(clone(item));
  }
  return out;
}

/**
 * Bambu sends AMS units and trays whole. An emptied slot arrives as {id, state: 0} (or just {id})
 * with no tray_type, and an unplugged unit is simply missing from ams.ams, so deep-merging them
 * would keep showing the old spool or unit. The incoming list is therefore the full set of units,
 * each taken as sent; trays are replaced by id, so a unit reported with only some of its trays
 * (or none) keeps the others.
 */
function mergeAmsUnits(prev, next) {
  if (!Array.isArray(next) || !next.every(hasId)) return clone(next);
  const old = Array.isArray(prev) ? prev.filter(hasId) : [];
  return next.map(u => {
    const unit = clone(u);
    const before = old.find(p => String(p.id) === String(u.id));
    if (before && Array.isArray(before.tray)) unit.tray = Array.isArray(u.tray) ? replaceById(before.tray, u.tray) : clone(before.tray);
    return unit;
  });
}

const PRINT_RULES = { ams: { ams: mergeAmsUnits } };

/**
 * Merge one MQTT message into the saved state and return the new state ({print, info}).
 * `print` status pushes (command "push_status") deep-merge into `print`, except AMS units and
 * trays, which replace what was there (see mergeAmsUnits); the get_version reply merges into
 * `info`. Replies to other clients' commands are ignored. Pass { replace: true } to start `print`
 * afresh (the first full report after a reconnect).
 */
export function mergeReport(prev, message, { replace = false } = {}) {
  const base = isObj(prev) ? prev : {};
  if (!isObj(message)) return base;
  let out = base;
  const p = message.print;
  if (isObj(p) && (p.command === undefined || p.command === 'push_status')) {
    out = { ...out, print: mergeValue(replace ? {} : base.print, p, PRINT_RULES) };
  }
  const info = message.info;
  if (isObj(info) && (info.command === 'get_version' || Array.isArray(info.module))) {
    out = { ...out, info: mergeValue(base.info, info) };
  }
  return out;
}

// ---------------------------------------------------------------------------
// View model
// ---------------------------------------------------------------------------

function jobState(s) {
  const v = String(s || '').toUpperCase();
  if (['IDLE', 'PREPARE', 'RUNNING', 'PAUSE', 'FINISH', 'FAILED'].includes(v)) return v;
  if (v === 'SLICING' || v === 'INIT') return 'PREPARE';
  return 'UNKNOWN';
}

const STATUS_LABELS = { IDLE: 'Idle', PREPARE: 'Preparing', RUNNING: 'Busy', PAUSE: 'Paused', FINISH: 'Finished', FAILED: 'Failed' };

/**
 * Decode an extruder's `snow` slot: {kind:'ams', unit, tray} | {kind:'ext', id} | null.
 * Newer firmware packs it as (ams_id << 8) | slot, the way Bambu Studio reads it: an external spool
 * is ams_id 254 or 255 with slot 0, and slot 255 means no slot (0xFFFF, or 0xFEFF on the X2D's left
 * extruder when nothing is loaded).
 */
function decodeSlot(snow) {
  const s = num(snow);
  if (s === null || s < 0 || s === 65535) return null;
  if (s === 254 || s === 255) return { kind: 'ext', id: s };
  if (s > 255) {
    const unit = s >> 8;
    const slot = s & 0xff;
    if (slot === 0xff) return null;
    if (unit === 254 || unit === 255) return { kind: 'ext', id: unit };
    return { kind: 'ams', unit, tray: unit >= 128 ? 0 : slot };
  }
  if (s >= 128) return { kind: 'ams', unit: s, tray: 0 };
  return { kind: 'ams', unit: Math.floor(s / 4), tray: s % 4 };
}

/**
 * The slot an extruder holds filament from, or null. Bambu Studio counts a slot as loaded only when
 * the extruder's `info` bit 1 (filament in the extruder) is set; a report without `info` is trusted.
 */
function loadedSlot(ext) {
  if (!ext) return null;
  const info = num(ext.info);
  if (info !== null && !(info & 0x2)) return null;
  return decodeSlot(ext.snow);
}

function nozzleTypeLabel(type, diameter) {
  const t = String(type || '');
  const d = num(diameter);
  let material = null;
  let highFlow = false;
  if (/^[A-Z]{2}\d+$/.test(t)) {
    material = { H: 'Hardened steel', S: 'Stainless steel', T: 'Tungsten carbide', E: 'E3D' }[t[0]] || null;
    highFlow = t[1] === 'H';
  } else if (t) {
    material = t.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
  }
  const parts = [material, highFlow ? 'high flow' : null, d !== null ? `${d} mm` : null].filter(Boolean);
  return parts.length ? parts.join(' ') : null;
}

/** Fan names for X2D/H2D air-duct parts (by id, then by function). */
const DUCT_NAMES = { 16: 'Part cooling', 32: 'Auxiliary', 48: 'Exhaust', 160: 'Chamber circulation' };
const DUCT_FUNC_NAMES = { 0: 'Part cooling', 1: 'Auxiliary', 2: 'Exhaust', 5: 'Auxiliary', 6: 'Chamber circulation' };

/** Old-style fan speed "0".."15" -> percent rounded to 10. */
function fanPercent(v) {
  const n = num(v);
  if (n === null) return null;
  return Math.round(((Math.max(0, Math.min(15, n)) / 15) * 100) / 10) * 10;
}

function trayView(t, unitIndex, activeId) {
  const trayId = num(t.id) ?? 0;
  const id = trayLabel(unitIndex, trayId);
  const empty = !t.tray_type;
  const color = empty ? null : colorFromHex(t.tray_color);
  const colors = empty ? [] : (Array.isArray(t.cols) ? t.cols.map(colorFromHex).filter(Boolean) : []);
  const remain = num(t.remain);
  return {
    id,
    unit: unitIndex,
    slot: trayId,
    empty,
    type: empty ? null : t.tray_type,
    name: empty ? null : t.tray_sub_brands || t.tray_type,
    color,
    colors: colors.length ? colors : color ? [color] : [],
    remain: !empty && remain !== null && remain >= 0 ? Math.min(100, remain) : null,
    active: id === activeId,
    tempMin: empty ? null : num(t.nozzle_temp_min),
    tempMax: empty ? null : num(t.nozzle_temp_max),
    // The filament's product code (tray_info_idx, e.g. GFA00); the printer tools' Auto matching needs it.
    sku: empty || typeof t.tray_info_idx !== 'string' ? null : t.tray_info_idx,
  };
}

function extView(t, id, side, activeId) {
  const empty = !t || !t.tray_type;
  return {
    id,
    side,
    label: 'EXT',
    empty,
    type: empty ? null : t.tray_type,
    name: empty ? null : t.tray_sub_brands || t.tray_type,
    color: empty ? null : colorFromHex(t.tray_color),
    active: id === activeId,
  };
}

/**
 * Dual-nozzle printers number their external spools like Bambu Studio's virtual trays: 254 feeds
 * the left (deputy, extruder 1) nozzle and 255 the right (main, extruder 0) one.
 */
function extSide(id) {
  const v = num(id);
  return v === 254 ? 'left' : v === 255 ? 'right' : null;
}

function extId(id, dual) {
  if (!dual) return 'EXT';
  const side = extSide(id);
  return side === 'left' ? 'EXT-L' : side === 'right' ? 'EXT-R' : 'EXT';
}

function slotId(slot, dual) {
  if (!slot) return null;
  if (slot.kind === 'ext') return extId(slot.id, dual);
  return trayLabel(slot.unit, slot.tray);
}

/**
 * The view model the web page draws. `raw` is mergeReport()'s output; `extras` carries what the
 * report doesn't: {printerName, model, modelName, firmware, modules, thumbUrl, recorder,
 * hmsText:{code: text | {text, hidden}}, connection, queueCount, camera:{available, transport},
 * version, now}.
 */
export function buildViewModel(raw, extras = {}) {
  const x = extras || {};
  const p = (raw && isObj(raw.print) && raw.print) || {};
  const info = (raw && isObj(raw.info) && raw.info) || {};
  const dev = isObj(p.device) ? p.device : {};
  const now = num(x.now) ?? Date.now();
  const hasReport = Object.keys(p).length > 0;

  const connection = {
    status: 'connecting',
    message: '',
    lastReportAt: null,
    ...(hasReport ? { status: 'online' } : {}),
    ...(isObj(x.connection) ? x.connection : {}),
  };
  const online = connection.status === 'online';

  // Printer and firmware.
  const mods = Array.isArray(info.module) ? info.module : [];
  const ota = mods.find(m => m && m.name === 'ota');
  const firmware = x.firmware || (ota && ota.sw_ver) || null;
  const otaNew = (p.upgrade_state && p.upgrade_state.ota_new_version_number) || (ota && ota.new_ver) || '';
  const updateAvailable = otaNew && otaNew !== firmware ? otaNew : null;
  const productName = ota && ota.product_name ? String(ota.product_name).replace(/^Bambu Lab\s*/i, '') : null;
  const extruders = (isObj(dev.extruder) && Array.isArray(dev.extruder.info) ? dev.extruder.info : []).filter(isObj);
  const dual = extruders.length >= 2;
  const sideOf = id => (dual ? (num(id) === 1 ? 'left' : num(id) === 0 ? 'right' : null) : null);
  const sideRank = s => (s === 'left' ? 0 : s === 'right' ? 1 : 2);

  const printer = {
    name: x.printerName || null,
    model: x.model || null,
    modelName: x.modelName || MODEL_NAMES[x.model] || productName || null,
    firmware,
    updateAvailable,
    wifiSignal: p.wifi_signal || null,
    nozzleCount: dual ? extruders.length : 1,
    modules: Array.isArray(x.modules)
      ? x.modules
      : mods.filter(m => m && m.visible !== false).map(m => ({ name: m.name || null, product: m.product_name || null, sw: m.sw_ver || null, hw: m.hw_ver && m.hw_ver !== 'N/A' ? m.hw_ver : null })),
  };
  if (!printer.name) printer.name = printer.modelName || 'Printer';

  // Job.
  const state = hasReport ? jobState(p.gcode_state) : 'UNKNOWN';
  const active = ['PREPARE', 'RUNNING', 'PAUSE'].includes(state);
  const remainingMin = num(p.mc_remaining_time);
  // A print the person stopped also ends in FAILED; the printer's code tells the two apart.
  const stopped = state === 'FAILED' && isCancelCode(p);
  let statusLabel = stopped ? 'Stopped' : STATUS_LABELS[state] || 'Idle';
  if (['offline', 'error', 'unconfigured'].includes(connection.status) || (!hasReport && connection.status !== 'online')) statusLabel = 'Offline';
  let stage = null;
  if (active) stage = stageName(p.stg_cur) || (state === 'PAUSE' ? 'Paused' : state === 'PREPARE' ? 'Preparing' : 'Printing');
  const job = {
    state,
    statusLabel,
    stopped,
    stage,
    name: jobNameOf(p),
    plate: plateOf(p),
    percent: num(p.mc_percent),
    remainingMin,
    finishAt: (state === 'RUNNING' || state === 'PREPARE') && remainingMin !== null ? new Date(Math.round((now + remainingMin * 60000) / 60000) * 60000).toISOString() : null,
    layer: num(p.layer_num),
    totalLayers: num(p.total_layer_num),
    thumbUrl: x.thumbUrl || null,
    printType: p.print_type || null,
    canPause: online && (state === 'RUNNING' || state === 'PREPARE'),
    canResume: online && state === 'PAUSE',
    canStop: online && active,
  };

  // Temperatures.
  let nozzles;
  if (dual) {
    nozzles = extruders
      .map((e, i) => {
        const id = num(e.id) ?? i;
        const side = sideOf(id);
        const t = unpackTemp(e.temp);
        return { id, side, label: side === 'left' ? 'L' : side === 'right' ? 'R' : '', current: t.current, target: t.target };
      })
      .sort((a, b) => sideRank(a.side) - sideRank(b.side) || a.id - b.id);
  } else if (extruders.length === 1 && extruders[0].temp !== undefined && p.nozzle_temper === undefined) {
    const t = unpackTemp(extruders[0].temp);
    nozzles = [{ id: num(extruders[0].id) ?? 0, side: null, label: '', current: t.current, target: t.target }];
  } else {
    nozzles = [{ id: 0, side: null, label: '', current: round(num(p.nozzle_temper)), target: round(num(p.nozzle_target_temper)) }];
  }
  let bed;
  const bedPacked = isObj(dev.bed) && isObj(dev.bed.info) && dev.bed.info.temp !== undefined ? dev.bed.info.temp : dev.bed_temp;
  if (bedPacked !== undefined && bedPacked !== null) bed = unpackTemp(bedPacked);
  else bed = { current: round(num(p.bed_temper)), target: round(num(p.bed_target_temper)) };
  let chamber = null;
  if (isObj(dev.ctc) && isObj(dev.ctc.info) && dev.ctc.info.temp !== undefined) chamber = unpackTemp(dev.ctc.info.temp);
  else if (num(p.chamber_temper) !== null) chamber = { current: round(num(p.chamber_temper)), target: null };

  // Speed, lights, fans.
  const level = num(p.spd_lvl);
  const speed = { level, name: speedName(level), percent: num(p.spd_mag) };
  const lightsList = Array.isArray(p.lights_report) ? p.lights_report : [];
  const chamberLight = lightsList.find(l => l && l.node === 'chamber_light');
  const workLight = lightsList.find(l => l && l.node === 'work_light');
  const lights = {
    chamber: chamberLight ? chamberLight.mode !== 'off' : null,
    work: workLight ? (['on', 'off', 'flashing'].includes(workLight.mode) ? workLight.mode : 'on') : null,
  };
  let fanList = [];
  const duct = isObj(dev.airduct) && Array.isArray(dev.airduct.parts) ? dev.airduct.parts.filter(isObj) : [];
  if (duct.length) {
    fanList = duct.map(f => ({ id: f.id, name: DUCT_NAMES[f.id] || DUCT_FUNC_NAMES[f.func] || `Fan ${f.id}`, percent: Math.max(0, Math.min(100, num(f.state) ?? 0)) }));
  } else {
    for (const [key, id, name] of [['cooling_fan_speed', 'part', 'Part cooling'], ['big_fan1_speed', 'aux', 'Auxiliary'], ['big_fan2_speed', 'chamber', 'Chamber']]) {
      const pct = fanPercent(p[key]);
      if (pct !== null) fanList.push({ id, name, percent: pct });
    }
  }
  const fans = { on: fanList.filter(f => f.percent > 0).length, list: fanList };

  // Which slot feeds the printer now.
  const ams = isObj(p.ams) ? p.ams : {};
  const trayNow = num(ams.tray_now);
  let activeTray = null;
  if (trayNow !== null && trayNow !== 255 && trayNow !== 254) activeTray = slotId(decodeSlot(trayNow), dual);
  else if (dual) {
    const st = num(dev.extruder && dev.extruder.state);
    const cur = st !== null ? (st >> 4) & 0x7 : null;
    const e = extruders.find(v => num(v.id) === cur);
    activeTray = slotId(loadedSlot(e), true);
  } else if (trayNow === 254) activeTray = 'EXT';

  // Nozzle hardware.
  const nozzleInfo = isObj(dev.nozzle) && Array.isArray(dev.nozzle.info) ? dev.nozzle.info.filter(isObj) : [];
  let nozzleHw;
  if (nozzleInfo.length) {
    nozzleHw = nozzleInfo
      .map((n, i) => {
        const id = num(n.id) ?? i;
        const ext = extruders.find(e => num(e.id) === id);
        return { id, side: sideOf(id), diameter: num(n.diameter), type: n.type || null, typeLabel: nozzleTypeLabel(n.type, n.diameter), tray: slotId(loadedSlot(ext), dual) };
      })
      .sort((a, b) => sideRank(a.side) - sideRank(b.side) || a.id - b.id);
  } else {
    const d = num(p.nozzle_diameter);
    nozzleHw = [{ id: 0, side: null, diameter: d, type: p.nozzle_type || null, typeLabel: nozzleTypeLabel(p.nozzle_type, d), tray: activeTray }];
  }

  // AMS units and external spools.
  const units = (Array.isArray(ams.ams) ? ams.ams : []).filter(isObj).map((u, i) => {
    const index = num(u.id) ?? i;
    const infoBits = typeof u.info === 'string' && /^[0-9a-fA-F]+$/.test(u.info) ? parseInt(u.info, 16) : null;
    const typeCode = infoBits !== null ? infoBits & 0xf : null;
    const feeds = infoBits !== null ? (infoBits >> 8) & 0xf : null;
    let type = AMS_TYPES[typeCode] || null;
    if (!type) type = index >= 128 ? 'AMS HT' : ['a1', 'a1mini'].includes(x.model) ? 'AMS lite' : 'AMS';
    const dryTime = num(u.dry_time) ?? 0;
    const trays = (Array.isArray(u.tray) ? u.tray : []).filter(isObj).map(t => trayView(t, index, activeTray));
    return {
      id: String(u.id ?? i),
      index,
      label: unitLabel(index),
      type,
      humidityPct: num(u.humidity_raw),
      humidityLevel: num(u.humidity),
      tempC: num(u.temp),
      side: dual && feeds !== null ? (feeds === 1 ? 'left' : feeds === 0 ? 'right' : null) : null,
      drying: { active: dryTime > 0, remainingMin: dryTime > 0 ? dryTime : 0 },
      trays,
    };
  });
  let external = [];
  if (Array.isArray(p.vir_slot) && p.vir_slot.length) {
    external = p.vir_slot.filter(isObj).map(t => extView(t, extId(t.id, dual), dual ? extSide(t.id) : null, activeTray));
    external.sort((a, b) => sideRank(a.side) - sideRank(b.side));
  } else if (isObj(p.vt_tray)) {
    external = [extView(p.vt_tray, 'EXT', null, activeTray)];
  }

  // Alerts.
  const hex8 = n => (Number(n) >>> 0).toString(16).toUpperCase().padStart(8, '0');
  const hmsText = isObj(x.hmsText) ? x.hmsText : {};
  const hms = (Array.isArray(p.hms) ? p.hms : []).filter(isObj).map(h => {
    const code = (hex8(h.attr) + hex8(h.code)).match(/.{4}/g).join('-');
    const entry = hmsText[code];
    const text = isObj(entry) ? entry.text ?? null : entry ?? null;
    return { code, text, hidden: isObj(entry) ? !!entry.hidden : false };
  });

  // Camera, storage, AI detection.
  const ipcam = isObj(p.ipcam) ? p.ipcam : {};
  const cam = isObj(dev.cam) ? dev.cam : {};
  const camX = isObj(x.camera) ? x.camera : {};
  const camera = {
    available: camX.available ?? (Object.keys(ipcam).length > 0 ? true : null),
    transport: camX.transport ?? (x.model ? (['a1', 'a1mini', 'p1s', 'p1p'].includes(x.model) ? 'tcp' : 'rtsp') : null),
    resolution: ipcam.resolution || null,
    timelapseEnabled: ipcam.timelapse !== undefined ? ipcam.timelapse === 'enable' : null,
  };
  const pick = k => num(ipcam[k] ?? cam[k]);
  const storage = { internalFreeKb: pick('tl_internal_free_kb'), internalTotalKb: pick('tl_internal_total_kb'), externalFreeKb: pick('tl_external_free_kb'), externalTotalKb: pick('tl_external_total_kb') };
  const xc = isObj(p.xcam) ? p.xcam : {};
  const bool = v => (v === undefined || v === null ? null : !!v);
  const xcam = { spaghetti: bool(xc.spaghetti_detector), firstLayer: bool(xc.first_layer_inspector), buildplateMarker: bool(xc.buildplate_marker_detector), haltSensitivity: xc.halt_print_sensitivity || null };

  const rec = isObj(x.recorder) ? x.recorder : {};
  return {
    serverTime: new Date(now).toISOString(),
    version: x.version || null,
    connection,
    printer,
    job,
    temps: { nozzles, bed, chamber },
    speed,
    lights,
    fans,
    nozzles: nozzleHw,
    ams: { units, external, activeTray },
    hms,
    camera,
    storage,
    xcam,
    recorder: { active: !!rec.active, frames: num(rec.frames) ?? 0, name: rec.name || null },
    queueCount: num(x.queueCount) ?? 0,
  };
}

/** A string that changes only when the view model does (ignores the clock and the last-report time). */
export function viewModelSignature(vm) {
  if (!vm) return '';
  const { serverTime, connection, ...rest } = vm;
  const { lastReportAt, ...conn } = connection || {};
  return JSON.stringify([conn, rest]);
}
