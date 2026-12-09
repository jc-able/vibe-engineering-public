/**
 * Print dialog: thumbnail, file name, plate picker, print time and weight, a live picture of
 * the build plate (a fresh snapshot every 3 s), time-lapse and bed-leveling toggles, the filament
 * to print with (Auto, the external spool, or one AMS tray per filament) and a required
 * "The build plate is empty" tick before Start. Start posts /api/print and shows the server's
 * progress ('action' events) and any error in plain words. When the printer tools ask a person to
 * check something first (409 needsConfirm), their question is shown and, on a yes, the same print
 * is sent again with confirmedPrompt:true.
 *
 * The tick is cleared whenever the printer's job state or connection changes and after an error,
 * and can't be ticked while the printer is busy or offline: it is always ticked right before a send.
 *
 *   openPrintDialog({ fileId } | { queueId }, { item }?) -> Promise<sheet>
 *     item (optional): a Files/Models item {name, thumbUrl, plates, printTimeSec, weightG, printable}
 *     so the dialog doesn't have to look the file up again.
 *   Also available as window.vibe.openPrintDialog (app.js loads this module on first use).
 */
import {
  h, clear, icon, fmt, store, router, getJSON, postJSON, openSheet, toast, toggleSwitch,
  thumbImg, spinner, skeleton,
} from '../app.js';
import { askPrinterCheck } from './job-card.js';
import { autoMatch, pickedNote } from '../filament-match.js';

const BUSY = new Set(['RUNNING', 'PAUSE', 'PREPARE']);
const SNAPSHOT_EVERY_MS = 3000;
const LAN_HINT = /-26\b|LAN Only|Developer Mode|0500-0500-0001-0007/i;

const num = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : null);

/** Find a file's details when only its id is known (e.g. a deep link or the Devices queue). */
async function lookupFile(fileId, signal) {
  for (const source of ['local', 'printer']) {
    try {
      const res = await getJSON(`/api/files?kind=model&source=${source}`, { signal });
      const hit = (res?.items || []).find((x) => x.id === fileId);
      if (hit) return hit;
    } catch (err) {
      if (err.name === 'AbortError') throw err;
    }
  }
  try {
    const models = await getJSON('/api/models', { signal });
    const m = (Array.isArray(models) ? models : []).find((x) => x.sliced?.id === fileId);
    if (m) return { ...m.sliced, name: m.sliced.name || m.name, thumbUrl: m.sliced.thumbUrl || m.renders?.[0] || null };
  } catch (err) {
    if (err.name === 'AbortError') throw err;
  }
  return null;
}

async function lookupQueueJob(queueId, signal) {
  const res = await getJSON('/api/queue', { signal });
  const jobs = Array.isArray(res) ? res : res?.jobs || [];
  return jobs.find((j) => j.id === queueId) || null;
}

/** Normalise what we know about the thing being printed. */
function describe({ fileId, queueId, item, job }) {
  if (queueId) {
    return {
      kind: 'queue',
      name: job?.name || 'Queued print',
      thumbUrl: job?.thumbUrl || null,
      plates: [],
      fixedPlate: num(job?.plate) || 1,
      filaments: null, // filled in from the file when it can be found
      queuedAms: job?.ams ?? 'auto', // the filament choice saved with the job
      printTimeSec: num(job?.printTimeSec),
      weightG: num(job?.weightG),
      printable: !!job && job.status !== 'printing' && job.status !== 'done',
      problem: !job ? 'This job is no longer in the queue.' : job.status === 'printing' ? 'This job is printing already.' : job.status === 'done' ? 'This job has finished. Add it to the queue again to reprint it.' : null,
      copies: job?.copies > 1 ? `Copy ${Math.min((job.printed || 0) + 1, job.copies)} of ${job.copies}` : null,
    };
  }
  const plates = (item?.plates || []).filter((p) => num(p?.index));
  return {
    kind: 'file',
    name: item?.name || 'Selected file',
    thumbUrl: item?.thumbUrl || null,
    plates,
    fixedPlate: null,
    filaments: null,
    printTimeSec: num(item?.printTimeSec),
    weightG: num(item?.weightG),
    printable: item ? item.printable !== false : true,
    problem: item && item.printable === false ? 'This file isn’t sliced for printing yet. Ask your agent to slice it first.' : null,
    fileId,
  };
}

function plainProblem(state) {
  const conn = state?.connection?.status;
  if (conn === 'unconfigured') return 'No printer is set up yet.';
  if (conn === 'offline' || conn === 'error') return 'The printer is offline. Check that it’s on and on the same network.';
  if (conn && conn !== 'online') return 'Waiting for the printer to connect…';
  if (BUSY.has(state?.job?.state)) return 'The printer is busy with another print. You can start this one when it’s done.';
  return null;
}

/** What the plate tick depends on: a change here means the plate may no longer be what was checked. */
const plateStateKey = (s) => JSON.stringify([s?.connection?.status || null, s?.job?.state || null]);

/** How to turn on LAN Only + Developer Mode on this printer (the menus differ: references/printers.md). */
function lanSteps(message) {
  const model = String(store.state?.printer?.model || '').toLowerCase();
  // result=-26 only happens on the X2D's native route; its sentence names LAN Only + Developer Mode.
  const x2OrH2 = /^(x2|h2)/.test(model) || (!model && /not in LAN Only \+ Developer Mode/i.test(message));
  return x2OrH2
    ? 'On the printer, open Settings → LAN Only and turn it on, then tap “LAN Only” to open its page and turn on Developer Mode (only for 3D printing). Then try again. The phone app and cloud printing pause while it’s on.'
    : 'On the printer, open Settings → Network (WLAN), turn on LAN Only Mode, then turn on Developer Mode below it, and try again. The phone app and cloud printing pause while it’s on.';
}

// ---------------------------------------------------------------------------
// Filament: the AMS trays in the live state, and a sensible tray for each filament
// ---------------------------------------------------------------------------

/** Loaded AMS trays as print_3mf's absolute tray numbers (unit * 4 + slot; an AMS HT unit is its id). */
function loadedTrays(state) {
  const out = [];
  for (const u of state?.ams?.units || []) {
    for (const t of u.trays || []) {
      if (t.empty) continue;
      const unit = num(t.unit) ?? num(u.index) ?? 0;
      out.push({ abs: unit >= 128 ? unit : unit * 4 + (num(t.slot) ?? 0), id: t.id, type: t.type || '', name: t.name || t.type || 'Filament', color: t.color || null, side: u.side || null, sku: typeof t.sku === 'string' ? t.sku : null });
    }
  }
  return out;
}

const isDual = (state) => (state?.temps?.nozzles || []).length > 1 || (state?.ams?.units || []).some((u) => u.side);

function rgb(hex) {
  const m = /^#?([0-9a-f]{6})/i.exec(String(hex || ''));
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The loaded tray closest to a filament: same type first, then the nearest colour. */
function bestTray(filament, trays, taken) {
  const type = String(filament?.type || '').toLowerCase();
  const want = rgb(filament?.color);
  const score = (t) => {
    let s = String(t.type).toLowerCase() === type ? 0 : 1e6;
    const c = rgb(t.color);
    if (want && c) s += Math.hypot(want[0] - c[0], want[1] - c[1], want[2] - c[2]);
    else s += 500;
    if (taken.has(t.abs)) s += 1e3;
    return s;
  };
  return [...trays].sort((a, b) => score(a) - score(b))[0] || null;
}

function trayText(t, dual) {
  // The nozzle side first, so a narrow phone cuts the filament name rather than the side.
  const side = dual && t.side ? `${t.side[0].toUpperCase()}${t.side.slice(1)} nozzle` : null;
  return [side, t.id, t.name].filter(Boolean).join(' · ');
}

/** The live "Check the build plate" picture: one snapshot request at a time, every 3 s. */
function createPlateCheck() {
  const frame = h('div', { class: 'pd-cam' });
  const caption = h('span', { class: 'pd-cam-caption' }, 'Getting a picture…');
  const live = h('span', { class: 'pd-cam-live', hidden: true }, h('i'), 'Live');
  const el = h('section', { class: 'pd-section pd-check', 'aria-label': 'Check the build plate' },
    h('div', { class: 'pd-section-head' }, h('h3', null, 'Check the build plate'), live),
    frame,
    h('div', { class: 'pd-cam-foot' }, caption));
  let timer = null;
  let alive = true;
  let lastOk = 0;
  let img = null;
  clear(frame, h('div', { class: 'pd-cam-wait' }, spinner(24)));

  const schedule = (ms) => { clearTimeout(timer); if (alive) timer = setTimeout(tick, ms); };
  const blocked = (title, text) => {
    live.hidden = true;
    img = null;
    clear(frame, h('div', { class: 'pd-cam-msg' }, icon('camera', { size: 26 }), h('strong', null, title), text ? h('span', null, text) : null));
    caption.textContent = 'Look through the door to check the plate.';
  };

  function tick() {
    if (!alive) return;
    const cam = store.state?.camera;
    const conn = store.state?.connection?.status;
    if (conn && conn !== 'online') { blocked(conn === 'unconfigured' ? 'No printer is set up yet' : conn === 'connecting' ? 'Connecting to the printer…' : 'The printer is offline', null); schedule(SNAPSHOT_EVERY_MS); return; }
    if (cam && cam.available === false) { blocked('The camera isn’t available', 'Turn on LAN Only Liveview on the printer to see the plate here.'); schedule(SNAPSHOT_EVERY_MS * 2); return; }
    if (document.hidden) { schedule(SNAPSHOT_EVERY_MS); return; }
    const next = new Image();
    next.alt = 'The build plate, seen by the printer camera';
    next.decoding = 'async';
    next.className = 'pd-cam-img';
    next.onload = () => {
      if (!alive) return;
      lastOk = Date.now();
      if (img) img.replaceWith(next); else clear(frame, next);
      img = next;
      live.hidden = false;
      caption.textContent = `Updated ${fmt.time(new Date(lastOk))} · refreshes every 3 seconds`;
      schedule(SNAPSHOT_EVERY_MS);
    };
    next.onerror = () => {
      if (!alive) return;
      if (img && Date.now() - lastOk < 15000) caption.textContent = 'The camera is slow to answer. Trying again…';
      else blocked('Couldn’t get a picture', 'The camera didn’t answer. Trying again…');
      schedule(SNAPSHOT_EVERY_MS * 2);
    };
    next.src = `/api/camera/snapshot?t=${Date.now()}`;
  }

  tick();
  return {
    el,
    stop() {
      alive = false;
      clearTimeout(timer);
      live.hidden = true;
      if (lastOk) caption.textContent = `Last picture ${fmt.time(new Date(lastOk))}`;
    },
  };
}

function optionRow({ title, sub, checked, onChange }) {
  const toggle = toggleSwitch({ checked, label: title, onChange });
  const row = h('div', { class: 'pd-option' },
    h('div', { class: 'pd-option-text' }, h('div', { class: 'pd-option-title' }, title), sub ? h('div', { class: 'pd-option-sub' }, sub) : null),
    toggle);
  row.addEventListener('click', (e) => { if (e.target === row || !toggle.contains(e.target)) toggle.click(); });
  return row;
}

export async function openPrintDialog({ fileId, queueId } = {}, { item } = {}) {
  const abort = new AbortController();
  let plateCheck = null;
  let unsubState = null;
  let unsubAction = null;

  const sheet = openSheet({
    title: 'Start print',
    className: 'sheet-print',
    content: h('div', { class: 'pd-loading' }, h('div', { class: 'pd-head' }, skeleton({ height: 72 }), skeleton({ lines: 2 })), skeleton({ height: 180 }), skeleton({ lines: 3 })),
    onClose: () => {
      abort.abort();
      plateCheck?.stop();
      unsubState?.();
      unsubAction?.();
    },
  });

  if (!fileId && !queueId) {
    sheet.setContent(h('p', { class: 'sheet-text' }, 'Choose a file to print first.'));
    return sheet;
  }

  // 1. Work out what we're printing.
  let info;
  try {
    if (queueId) {
      const job = await lookupQueueJob(queueId, abort.signal);
      info = describe({ queueId, job });
      // The queue doesn't list the file's filaments: read them from the file, for the tray picker.
      if (job?.fileId) {
        const file = await lookupFile(job.fileId, abort.signal);
        const plate = (file?.plates || []).find((p) => num(p?.index) === info.fixedPlate);
        if (plate && Array.isArray(plate.filaments)) info.filaments = plate.filaments;
      }
    } else info = describe({ fileId, item: item || (await lookupFile(fileId, abort.signal)) });
  } catch (err) {
    if (err.name === 'AbortError') return sheet;
    sheet.setContent(h('div', { class: 'pd-error' }, icon('warning', { size: 22 }), h('div', null, err.message)));
    return sheet;
  }
  if (sheet.closed) return sheet;

  // 2. Form state.
  const startPlate = info.fixedPlate || num(item?.plate) || info.plates[0]?.index || 1;
  const form = {
    plate: startPlate,
    timelapse: store.state?.camera?.timelapseEnabled === true,
    bedLeveling: true,
    plateEmpty: false,
    tickCleared: false, // the tick was taken off because the printer changed: say why
    ams: info.kind === 'queue' ? 'queue' : 'auto', // queue | auto | external | trays
    amsTouched: false, // the person chose a filament option; until then Auto or picked trays follow the printer
    trays: [], // absolute tray per filament when ams === 'trays'
    phase: 'form', // form | sending | ok | error
    message: '',
  };

  const plateInfo = () => info.plates.find((p) => p.index === form.plate) || null;
  /** The filaments the chosen plate uses, in filament order (print_3mf's ams_slots order), or null when unknown. */
  const plateFilaments = () => {
    const list = info.kind === 'queue' ? info.filaments : plateInfo()?.filaments;
    if (!Array.isArray(list) || !list.length) return null;
    return [...list].sort((a, b) => (num(a.id) ?? 0) - (num(b.id) ?? 0));
  };

  // Header: thumbnail, name, plate · time · weight
  const headThumb = h('div', { class: 'pd-thumb-wrap' });
  const headSub = h('div', { class: 'pd-sub' });
  const head = h('div', { class: 'pd-head' }, headThumb,
    h('div', { class: 'pd-head-text' }, h('div', { class: 'pd-name', title: info.name }, info.name), headSub));

  const stats = h('div', { class: 'pd-stats' });
  function renderHead() {
    const p = plateInfo();
    clear(headThumb, thumbImg(p?.thumbUrl || info.thumbUrl, { cls: 'pd-thumb', icon: 'cube' }));
    const plateCount = info.plates.length;
    clear(headSub, [
      info.fixedPlate ? `Plate ${info.fixedPlate}` : plateCount > 1 ? `Plate ${form.plate} of ${plateCount}` : plateCount === 1 ? 'Plate 1' : null,
      info.copies,
    ].filter(Boolean).join(' · ') || 'Sliced file');
    const time = num(p?.printTimeSec) ?? info.printTimeSec;
    const weight = num(p?.weightG) ?? info.weightG;
    clear(stats,
      h('div', { class: 'pd-stat' }, icon('clock', { size: 20 }), h('div', null, h('div', { class: 'pd-stat-val' }, time != null ? fmt.hours(time) : '—'), h('div', { class: 'pd-stat-label' }, 'Print time'))),
      h('div', { class: 'pd-stat' }, icon('weight', { size: 20 }), h('div', null, h('div', { class: 'pd-stat-val' }, weight != null ? fmt.grams(weight) : '—'), h('div', { class: 'pd-stat-label' }, 'Filament'))));
  }

  // Plate picker (only when there's a choice)
  const platePicker = info.plates.length > 1 ? h('section', { class: 'pd-section', 'aria-label': 'Plate' },
    h('div', { class: 'pd-section-head' }, h('h3', null, 'Plate')),
    h('div', { class: 'pd-plates', role: 'radiogroup', 'aria-label': 'Choose a plate' })) : null;
  function renderPlates() {
    if (!platePicker) return;
    const row = platePicker.querySelector('.pd-plates');
    clear(row, info.plates.map((p) => h('button', {
      class: ['pd-plate', p.index === form.plate && 'selected'],
      type: 'button',
      role: 'radio',
      'aria-checked': String(p.index === form.plate),
      disabled: form.phase === 'sending' || form.phase === 'ok',
      onClick: () => { form.plate = p.index; form.trays = []; if (form.ams === 'trays' && !form.amsTouched) form.ams = 'auto'; renderPlates(); renderHead(); renderFilament(); },
    },
    thumbImg(p.thumbUrl || info.thumbUrl, { cls: 'pd-plate-thumb', icon: 'plate' }),
    h('span', { class: 'pd-plate-label' }, `Plate ${p.index}`),
    num(p.printTimeSec) != null ? h('span', { class: 'pd-plate-sub' }, fmt.hours(p.printTimeSec)) : null)));
  }

  plateCheck = createPlateCheck();

  const options = h('section', { class: 'pd-section pd-options', 'aria-label': 'Options' },
    optionRow({ title: 'Record time-lapse on the printer', sub: 'Saved to the printer’s storage', checked: form.timelapse, onChange: (v) => { form.timelapse = v; } }),
    optionRow({ title: 'Auto bed leveling', sub: 'Recommended before every print', checked: form.bedLeveling, onChange: (v) => { form.bedLeveling = v; } }));

  // Filament: Auto, the external spool, or one AMS tray per filament.
  const filamentBody = h('div');
  const filamentSection = h('section', { class: 'pd-section', 'aria-label': 'Filament' },
    h('div', { class: 'pd-section-head' }, h('h3', null, 'Filament')),
    filamentBody);

  /** Keep a tray for every filament, starting from the closest loaded tray. */
  function fillTrays(filaments, trays) {
    const valid = new Set(trays.map((t) => t.abs));
    // Trays already chosen (by the person, or matched exactly) stay; only the gaps get the closest tray.
    const taken = new Set(form.trays.filter((t) => valid.has(t)));
    form.trays = filaments.map((f, i) => {
      const keep = form.trays[i];
      if (keep !== undefined && keep !== null && valid.has(keep)) return keep;
      const t = bestTray(f, trays, taken);
      if (t) taken.add(t.abs);
      return t ? t.abs : null;
    });
  }

  function renderFilament() {
    const state = store.state;
    const trays = loadedTrays(state);
    const dual = isDual(state);
    const filaments = plateFilaments();
    const locked = form.phase === 'sending' || form.phase === 'ok';
    const canPick = !!(filaments && trays.length);
    // Auto only starts when a tray holds the exact filament (product and colour) the file was sliced
    // for. A file sliced from an STL asks for the slicer's default, so pick the closest trays instead
    // (until the person chooses for themselves), and say so.
    const match = canPick ? autoMatch(filaments, trays) : { known: false, ok: true, chosen: [], missing: [] };
    const autoWouldStop = match.known && !match.ok;
    // A queue job follows too when its saved choice is Auto (the default when it was queued).
    const follows = info.kind !== 'queue' || info.queuedAms === 'auto';
    const plain = info.kind === 'queue' ? 'queue' : 'auto';
    if (!form.amsTouched && follows && ['auto', 'queue', 'trays'].includes(form.ams)) {
      const next = autoWouldStop && canPick ? 'trays' : plain;
      // Picking afresh: keep every tray Auto would have matched exactly, and fill only the gaps.
      if (next === 'trays' && form.ams !== 'trays') form.trays = [...match.chosen];
      form.ams = next;
    }
    if (form.ams === 'trays' && !canPick) form.ams = plain;
    const picked = form.ams === 'trays' && !form.amsTouched && autoWouldStop;
    const onlyNoSku = autoWouldStop && match.missing.every((m) => m.reason === 'no_sku');
    const choices = [
      info.kind === 'queue' ? { key: 'queue', title: 'As queued', sub: 'Use the filament choice saved with this queue job.' } : null,
      {
        key: 'auto',
        title: 'Auto',
        sub: !autoWouldStop
          ? 'Match each filament to an AMS tray loaded with the same filament and colour.'
          : onlyNoSku
            ? 'This file doesn’t say which Bambu filament it needs, so Auto can’t match it.'
            : 'Needs an AMS tray with the exact filament and colour this file was sliced for, for every filament.',
      },
      { key: 'external', title: 'External spool', sub: dual ? 'Feed from an external spool. Each filament uses the spool on the nozzle it was sliced for.' : 'Feed from the external spool instead of the AMS.' },
      {
        key: 'trays',
        title: 'Choose AMS trays',
        sub: !trays.length ? 'No loaded AMS trays are reported right now.' : !filaments ? 'This file doesn’t list its filaments, so trays can’t be matched here.' : filaments.length === 1 ? 'Pick the tray for the plate’s filament.' : `Pick the tray for each of the plate’s ${filaments.length} filaments.`,
        disabled: !canPick,
      },
    ].filter(Boolean);
    const list = h('div', { class: 'option-list', role: 'radiogroup', 'aria-label': 'Filament to print with' },
      choices.map((c) => h('button', {
        class: ['option', form.ams === c.key && 'selected'],
        type: 'button',
        role: 'radio',
        'aria-checked': String(form.ams === c.key),
        disabled: locked || !!c.disabled,
        onClick: () => { form.ams = c.key; form.amsTouched = true; renderFilament(); },
      },
      h('span', { class: 'option-main' }, h('span', { class: 'option-title' }, c.title), h('span', { class: 'option-sub' }, c.sub)),
      form.ams === c.key ? icon('check', { size: 22, cls: 'option-check' }) : null)));

    let rows = null;
    let warnings = [];
    if (form.ams === 'trays' && canPick) {
      fillTrays(filaments, trays);
      rows = h('div', { class: 'pd-options', style: { marginTop: '10px' } }, filaments.map((f, i) => {
        const chosen = trays.find((t) => t.abs === form.trays[i]);
        if (chosen && f.type && chosen.type && chosen.type.toLowerCase() !== String(f.type).toLowerCase()) {
          warnings.push(`Tray ${chosen.id} holds ${chosen.type}, but filament ${f.id ?? i + 1} was sliced for ${f.type}.`);
        }
        const select = h('select', {
          class: 'select-btn',
          'aria-label': `AMS tray for filament ${f.id ?? i + 1}`,
          disabled: locked,
          style: { maxWidth: '60%' },
          onChange: (e) => { form.trays[i] = Number(e.target.value); form.amsTouched = true; renderFilament(); },
        }, trays.map((t) => h('option', { value: String(t.abs), selected: t.abs === form.trays[i] }, trayText(t, dual))));
        select.value = String(form.trays[i]);
        return h('div', { class: 'pd-option', style: { cursor: 'default' } },
          h('span', { class: 'swatch', style: f.color ? { background: f.color } : null, 'aria-hidden': 'true' }),
          h('div', { class: 'pd-option-text' },
            h('div', { class: 'pd-option-title' }, `Filament ${f.id ?? i + 1}${f.type ? ` · ${f.type}` : ''}`),
            h('div', { class: 'pd-option-sub' }, [f.color, num(f.usedG) != null ? fmt.grams(f.usedG) : null].filter(Boolean).join(' · ') || 'Sliced for this plate')),
          select);
      }));
    }
    const note = form.ams === 'trays' && canPick && dual
      ? 'Each tray shows the nozzle it feeds. Pick trays on the nozzle the file was sliced for.'
      : null;
    const why = picked ? pickedNote(match.missing, filaments.length) : '';
    clear(filamentBody, list,
      why ? h('div', { class: 'pd-notice', style: { marginTop: '10px' } }, icon('info', { size: 18 }), h('span', null, why)) : null,
      rows,
      note ? h('p', { class: 'pd-option-sub', style: { marginTop: '8px' } }, note) : null,
      warnings.length ? h('div', { class: 'pd-notice', style: { marginTop: '8px' } }, icon('warning', { size: 18 }), h('span', null, warnings.join(' '))) : null);
  }

  /** The `ams` to send, or undefined for "as queued". */
  function amsForBody() {
    if (form.ams === 'queue') return undefined;
    if (form.ams === 'trays') return form.trays.every((n) => Number.isInteger(n)) ? [...form.trays] : 'auto';
    return form.ams;
  }

  const checkbox = h('input', {
    type: 'checkbox', class: 'pd-check-input', id: `pd-empty-${Date.now()}`, required: true,
    onChange: (e) => { form.plateEmpty = e.target.checked; form.tickCleared = false; renderFoot(); },
  });
  const confirmRow = h('label', { class: 'pd-confirm', for: checkbox.id },
    checkbox,
    h('span', { class: 'pd-checkmark', 'aria-hidden': 'true' }, icon('check', { size: 18, stroke: 2.6 })),
    h('span', { class: 'pd-confirm-text' },
      h('span', { class: 'pd-confirm-title' }, 'The build plate is empty'),
      h('span', { class: 'pd-confirm-sub' }, 'Nothing is left on the plate from the last print.')));

  /** Take the tick off: the person ticks it again right before the next send. */
  function clearTick(because) {
    if (form.plateEmpty && because) form.tickCleared = true;
    form.plateEmpty = false;
    checkbox.checked = false;
  }

  function renderConfirm() {
    const blocked = !!(info.problem || plainProblem(store.state)) || !info.printable;
    if (blocked && form.phase !== 'ok') clearTick(false);
    checkbox.disabled = form.phase === 'sending' || form.phase === 'ok' || blocked;
  }

  const notice = h('div', { class: 'pd-notice', hidden: true });
  const statusBox = h('div', { class: 'pd-status', hidden: true, role: 'status', 'aria-live': 'polite' });

  function renderNotice() {
    const problem = info.problem || (form.phase === 'form' || form.phase === 'error' ? plainProblem(store.state) : null);
    notice.hidden = !problem;
    if (problem) clear(notice, icon('warning', { size: 18 }), h('span', null, problem));
  }

  function renderStatus() {
    statusBox.hidden = form.phase === 'form';
    statusBox.className = `pd-status pd-status-${form.phase}`;
    if (form.phase === 'sending') {
      clear(statusBox, spinner(18), h('span', null, form.message || 'Sending the print to the printer…'));
    } else if (form.phase === 'ok') {
      clear(statusBox, icon('check', { size: 20, stroke: 2.4 }), h('span', null, form.message || 'The print started.'));
    } else if (form.phase === 'error') {
      const hint = LAN_HINT.test(form.message)
        ? h('div', { class: 'pd-hint' },
          h('strong', null, 'How to fix it'),
          h('span', null, lanSteps(form.message)),
          h('a', { class: 'link-btn', href: '#/cloud', onClick: () => sheet.close() }, 'More about LAN Only and cloud'))
        : null;
      clear(statusBox, icon('warning', { size: 20 }), h('div', { class: 'pd-status-body' }, h('span', null, form.message || 'The print didn’t start.'), hint));
    }
  }

  const startBtn = h('button', { class: 'btn btn-primary btn-block pd-start', type: 'button', onClick: start }, icon('play', { size: 18 }), h('span', null, 'Start print'));
  const footHint = h('div', { class: 'pd-foot-hint' });
  function renderFoot() {
    if (form.phase === 'ok') {
      sheet.setFooter(h('div', { class: 'btn-row' },
        h('button', { class: 'btn', type: 'button', onClick: () => sheet.close() }, 'Close'),
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => { sheet.close(); router.navigate('#/devices'); } }, 'Watch it print')));
      return;
    }
    const problem = info.problem || plainProblem(store.state);
    const ready = form.plateEmpty && !problem && info.printable && form.phase !== 'sending';
    startBtn.disabled = !ready;
    clear(startBtn, form.phase === 'sending' ? spinner(18) : icon('play', { size: 18 }), h('span', null, form.phase === 'sending' ? 'Starting…' : form.phase === 'error' ? 'Try again' : 'Start print'));
    footHint.textContent = problem || form.phase === 'sending'
      ? ''
      : form.plateEmpty
        ? ''
        : form.tickCleared
          ? 'The printer changed since you ticked the box. Check the build plate and tick it again.'
          : 'Tick “The build plate is empty” to start.';
    footHint.hidden = !footHint.textContent;
    sheet.setFooter(h('div', { class: 'pd-foot' }, footHint, startBtn));
  }

  async function start() {
    if (startBtn.disabled || form.phase === 'sending') return;
    const keyAtStart = plateStateKey(store.state);
    form.phase = 'sending';
    form.message = '';
    renderAll();
    revealStatus();
    unsubAction?.();
    unsubAction = store.on('action', (a) => {
      if (!a || (a.action && a.action !== 'print') || form.phase !== 'sending') return;
      if (a.status === 'running' && a.message) { form.message = a.message; renderStatus(); }
    });
    const ams = amsForBody();
    const body = {
      ...(info.kind === 'queue' ? { queueId } : { fileId }),
      plate: form.plate,
      timelapse: !!form.timelapse,
      bedLeveling: !!form.bedLeveling,
      plateConfirmed: true,
      ...(ams !== undefined ? { ams } : {}),
    };
    try {
      let res;
      let extra = {};
      for (let tries = 0; ; tries++) {
        try {
          res = await postJSON('/api/print', { ...body, ...extra });
          break;
        } catch (err) {
          if (err.status !== 409 || !err.body?.needsConfirm || tries >= 3) throw err;
          form.message = 'The printer tools want you to check the printer first.';
          renderStatus();
          const yes = await askPrinterCheck(err.body.prompt, { confirmText: 'I checked, start the print' });
          if (!yes) throw new Error('The print didn’t start: the printer tools’ check wasn’t confirmed.');
          if (plateStateKey(store.state) !== keyAtStart || plainProblem(store.state)) {
            throw new Error('The printer changed while you were deciding. Check the build plate and tick the box again.');
          }
          extra = { confirmedPrompt: true };
          form.message = '';
          renderStatus();
        }
      }
      form.phase = 'ok';
      form.message = res?.message || 'The print started.';
      if (sheet.closed) toast(form.message, 'ok');
      plateCheck.stop();
    } catch (err) {
      form.phase = 'error';
      form.message = err.message || 'The print didn’t start.';
      clearTick(false); // tick again right before the next try
      if (sheet.closed) toast(form.message, 'error');
    } finally {
      unsubAction?.();
      unsubAction = null;
    }
    if (!sheet.closed) { renderAll(); revealStatus(); }
  }

  // The result shows under the form: bring it into view next to the Start button.
  function revealStatus() {
    requestAnimationFrame(() => {
      try { statusBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* old browsers */ }
    });
  }

  function renderAll() {
    renderHead();
    renderPlates();
    renderFilament();
    renderNotice();
    renderConfirm();
    renderStatus();
    renderFoot();
  }

  sheet.setContent(h('div', { class: 'pd' },
    head,
    stats,
    notice,
    platePicker,
    plateCheck.el,
    options,
    filamentSection,
    confirmRow,
    statusBox));
  renderAll();

  // The printer can go busy/idle/offline while the dialog is open: a tick given before that no longer counts.
  let lastKey = plateStateKey(store.state);
  let lastAmsKey = JSON.stringify(loadedTrays(store.state));
  unsubState = store.subscribe((s) => {
    const key = plateStateKey(s);
    const amsKey = JSON.stringify(loadedTrays(s));
    if (amsKey !== lastAmsKey) {
      lastAmsKey = amsKey;
      if (form.phase === 'form' || form.phase === 'error') renderFilament();
    }
    if (key === lastKey) return;
    lastKey = key;
    if (form.phase === 'form' || form.phase === 'error') {
      clearTick(true);
      renderNotice();
      renderConfirm();
      renderFoot();
    }
  }, { immediate: false });

  return sheet;
}

// Register for the Devices page queue and anything else that wants to start a print.
if (typeof window !== 'undefined') {
  window.vibe = window.vibe || {};
  window.vibe.openPrintDialog = (opts, extra) => openPrintDialog(opts, extra);
}
