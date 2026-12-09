/**
 * Device Control tiles and their sheets.
 *
 *   createNozzleCard()          "Nozzle & Extruder" card with one or two big temperatures
 *   createSpeedTile()           Speed level, opens the speed sheet
 *   createLightTile()           Chamber light with an optimistic toggle (rolls back on error)
 *   createTempTile('bed' | 'chamber')
 *   createFanTile()             "4 fans on", opens the fan list
 *   createMotionTile()
 * Each returns { el, update(state), destroy() }.
 *
 *   openSpeedSheet(), openFanSheet(), openTempSheet(kind), openNozzleSheet(), openMotionSheet()
 *   SPEEDS  [{level, name, percent, text}]
 */
import { h, clear, icon, fmt, store, openSheet, toast, toggleSwitch, spinner } from '../app.js';
import { extruderArt } from './art.js';
// Controls go through postControl, so a question from the printer tools reaches the person.
import { postControl } from './job-card.js';

export const SPEEDS = [
  { level: 1, name: 'Silent', percent: 50, text: 'Quietest, about half speed' },
  { level: 2, name: 'Standard', percent: 100, text: 'The speed the file was sliced for' },
  { level: 3, name: 'Sport', percent: 124, text: 'Faster, a little louder' },
  { level: 4, name: 'Ludicrous', percent: 166, text: 'Fastest, best for simple parts' },
];

const TEMP_NOTE = 'Temperatures follow the print file. Ask your agent to change them.';

/** Memo helper: run `fn` only when the JSON of `value` changed. */
function memo() {
  let last;
  return (value, fn) => {
    const key = JSON.stringify(value);
    if (key === last) return;
    last = key;
    fn();
  };
}

function tempPair(t) {
  return [h('span', { class: 'tnum' }, fmt.temp(t?.current)), h('span', { class: 'tile-unit' }, ` /${fmt.temp(t?.target)}°C`)];
}

function tile({ label, onClick, cls, right }) {
  const value = h('div', { class: 'tile-value' });
  const el = h(onClick ? 'button' : 'div', { class: ['tile', cls, onClick && 'tile-btn'], type: onClick ? 'button' : null, onClick },
    h('div', { class: 'tile-head' }, h('span', { class: 'tile-label' }, label), onClick ? icon('chevron-right', { size: 20, cls: 'tile-chev' }) : null),
    h('div', { class: 'tile-row' }, value, right || null));
  return { el, value };
}

// ---------------------------------------------------------------------------
// Nozzle & Extruder
// ---------------------------------------------------------------------------

export function createNozzleCard() {
  const m = memo();
  const temps = h('div', { class: 'nozzle-temps' });
  const el = h('button', { class: 'card nozzle-card tile-btn', type: 'button', onClick: () => openNozzleSheet() },
    h('div', { class: 'tile-head' }, h('span', { class: 'tile-label' }, 'Nozzle & Extruder'), icon('chevron-right', { size: 20, cls: 'tile-chev' })),
    temps);
  return {
    el,
    update(state) {
      const nozzles = state?.temps?.nozzles || [];
      const active = activeSide(state);
      m([nozzles.map((n) => [n.side, Math.round(n.current ?? -1), Math.round(n.target ?? -1)]), active], () => {
        const dual = nozzles.length > 1;
        const big = (n) => h('div', { class: ['nozzle-temp', n.side && active === n.side && 'active'] },
          dual ? h('div', { class: 'nozzle-side' }, n.side === 'left' ? 'Left' : n.side === 'right' ? 'Right' : n.label || 'Nozzle') : null,
          h('div', { class: 'big-num' }, fmt.temp(n.current)),
          h('div', { class: 'big-unit' }, `/${fmt.temp(n.target)}°C`));
        if (!nozzles.length) clear(temps, h('div', { class: 'nozzle-temp' }, h('div', { class: 'big-num' }, '--'), h('div', { class: 'big-unit' }, '/--°C')), extruderArt({ dual: false }));
        else if (dual) {
          const left = nozzles.find((n) => n.side === 'left') || nozzles[0];
          const right = nozzles.find((n) => n !== left) || nozzles[1];
          clear(temps, big(left), extruderArt({ dual: true }), big(right));
        } else clear(temps, big(nozzles[0]), extruderArt({ dual: false }));
        temps.classList.toggle('single', !dual);
      });
    },
    destroy() {},
  };
}

/** Which side ('left' | 'right') is feeding right now, from the active tray. */
export function activeSide(state) {
  const ams = state?.ams;
  if (!ams?.activeTray) return null;
  for (const u of ams.units || []) if (u.trays?.some((t) => t.id === ams.activeTray || t.active)) return u.side || null;
  const ext = (ams.external || []).find((e) => e.id === ams.activeTray || e.active);
  return ext?.side || null;
}

// ---------------------------------------------------------------------------
// Speed
// ---------------------------------------------------------------------------

let pendingSpeed = null; // {level, until}

function effectiveSpeed(state) {
  const sp = state?.speed || {};
  if (pendingSpeed && Date.now() < pendingSpeed.until && sp.level !== pendingSpeed.level) return pendingSpeed.level;
  pendingSpeed = null;
  return sp.level;
}

export function createSpeedTile() {
  const m = memo();
  const t = tile({ label: 'Speed', onClick: () => openSpeedSheet(), cls: 'speed-tile' });
  return {
    el: t.el,
    update(state) {
      const level = effectiveSpeed(state);
      const name = SPEEDS.find((s) => s.level === level)?.name || state?.speed?.name || '--';
      m([name], () => { t.value.textContent = name; });
    },
    destroy() {},
  };
}

export function openSpeedSheet() {
  const job = store.state?.job;
  const canChange = job && ['RUNNING', 'PAUSE', 'PREPARE'].includes(job.state);
  let busy = null;
  const list = h('div', { class: 'option-list', role: 'radiogroup', 'aria-label': 'Print speed' });
  const render = () => {
    const current = effectiveSpeed(store.state);
    clear(list, SPEEDS.map((s) => h('button', {
      class: ['option', current === s.level && 'selected'],
      type: 'button',
      role: 'radio',
      'aria-checked': String(current === s.level),
      disabled: !canChange || !!busy,
      onClick: () => choose(s),
    },
    h('span', { class: 'option-main' },
      h('span', { class: 'option-title' }, s.name, h('span', { class: 'option-pct' }, `${s.percent}%`)),
      h('span', { class: 'option-sub' }, s.text)),
    busy === s.level ? spinner() : current === s.level ? icon('check', { size: 22, cls: 'option-check' }) : null)));
  };
  async function choose(s) {
    if (busy || s.level === effectiveSpeed(store.state)) return;
    busy = s.level;
    render();
    try {
      const res = await postControl({ action: 'speed', value: s.level });
      pendingSpeed = { level: s.level, until: Date.now() + 10000 };
      store.emit('local', { kind: 'speed' });
      toast(res?.message || `Speed set to ${s.name}.`, 'ok');
      sheet.close();
    } catch (err) {
      toast(err.message, err.declined ? 'info' : 'error');
      busy = null;
      render();
    }
  }
  render();
  const sheet = openSheet({
    title: 'Print speed',
    content: h('div', null, list, h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), canChange ? 'Speed applies to the print that is running now.' : 'Speed can only change while a print is running.')),
    onClose: () => unsub(),
  });
  const unsub = store.subscribe(() => { if (!busy) render(); }, { immediate: false });
  return sheet;
}

// ---------------------------------------------------------------------------
// Light (optimistic, with rollback)
// ---------------------------------------------------------------------------

let pendingLight = null; // {value, until}

function effectiveLight(state) {
  const actual = state?.lights?.chamber;
  if (pendingLight) {
    if (actual === pendingLight.value || Date.now() > pendingLight.until) pendingLight = null;
    else return pendingLight.value;
  }
  return actual;
}

export function createLightTile() {
  const m = memo();
  let busy = false;
  const toggle = toggleSwitch({
    label: 'Chamber light',
    onChange: async (next) => {
      busy = true;
      toggle.setBusy(true);
      pendingLight = { value: next, until: Date.now() + 10000 };
      store.emit('local', { kind: 'light' });
      paint(store.state, true);
      try {
        await postControl({ action: 'light', value: next ? 'on' : 'off' });
      } catch (err) {
        pendingLight = null;
        toast(err.message || 'The light didn’t change.', err.declined ? 'info' : 'error');
        store.emit('local', { kind: 'light' });
      }
      busy = false;
      toggle.setBusy(false);
      paint(store.state, true);
    },
  });
  const t = tile({ label: 'Light', cls: 'light-tile', right: toggle });
  // Keep every light tile on the page in step (Devices and Device Control share the state).
  const off = store.on('local', (e) => { if (e?.kind === 'light') paint(store.state, true); });

  function paint(state, force) {
    const on = effectiveLight(state);
    const reported = on === true || on === false;
    const offline = state?.connection?.status !== 'online';
    const apply = () => {
      t.value.textContent = !reported ? '--' : on ? 'On' : 'Off';
      toggle.setChecked(!!on);
      toggle.disabled = !reported || offline;
      toggle.title = !reported ? 'The printer hasn’t reported its light' : '';
    };
    if (force) apply();
    else m([on, reported, offline, busy], apply);
  }

  return {
    el: t.el,
    update(state) { paint(state, false); },
    destroy() { off(); },
  };
}

// ---------------------------------------------------------------------------
// Heatbed / Chamber
// ---------------------------------------------------------------------------

export function createTempTile(kind) {
  const m = memo();
  const t = tile({ label: kind === 'bed' ? 'Heatbed' : 'Chamber', onClick: () => openTempSheet(kind), cls: 'temp-tile' });
  return {
    el: t.el,
    update(state) {
      const v = kind === 'bed' ? state?.temps?.bed : state?.temps?.chamber;
      m([Math.round(v?.current ?? -999), Math.round(v?.target ?? -999), !!v], () => {
        if (!v) clear(t.value, h('span', { class: 'tile-muted' }, 'No sensor'));
        else clear(t.value, tempPair(v));
      });
    },
    destroy() {},
  };
}

function tempRow(label, ic, v) {
  return h('div', { class: 'info-row' },
    h('span', { class: 'info-row-icon' }, icon(ic, { size: 20 })),
    h('span', { class: 'info-row-label' }, label),
    h('span', { class: 'info-row-value' }, v ? `${fmt.temp(v.current)} / ${fmt.temp(v.target)}°C` : 'Not reported'));
}

export function openTempSheet(kind) {
  const titles = { bed: 'Heatbed', chamber: 'Chamber' };
  const body = h('div');
  const render = () => {
    const temps = store.state?.temps || {};
    const v = kind === 'bed' ? temps.bed : temps.chamber;
    clear(body,
      h('div', { class: 'sheet-big' }, h('span', { class: 'big-num' }, fmt.temp(v?.current)), h('span', { class: 'big-unit' }, ` /${fmt.temp(v?.target)}°C`)),
      h('div', { class: 'sheet-caption' }, v?.target ? `Heating to ${fmt.temp(v.target)}°C` : 'Not heating'),
      h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), TEMP_NOTE));
  };
  render();
  return liveSheet({ title: titles[kind] || 'Temperature', content: body }, render);
}

export function openNozzleSheet() {
  const body = h('div');
  const render = () => {
    const s = store.state || {};
    const nozzles = s.temps?.nozzles || [];
    const info = s.nozzles || [];
    clear(body,
      h('div', { class: 'info-list' },
        nozzles.map((n) => {
          const meta = info.find((x) => x.id === n.id || (n.side && x.side === n.side));
          const name = n.side === 'left' ? 'Left nozzle' : n.side === 'right' ? 'Right nozzle' : 'Nozzle';
          return h('div', { class: 'info-row' },
            h('span', { class: 'info-row-icon' }, icon('nozzle', { size: 20 })),
            h('span', { class: 'info-row-label' }, name, meta?.typeLabel ? h('small', null, meta.typeLabel) : null),
            h('span', { class: 'info-row-value' }, `${fmt.temp(n.current)} / ${fmt.temp(n.target)}°C`));
        }),
        tempRow('Heatbed', 'bed', s.temps?.bed),
        s.temps?.chamber ? tempRow('Chamber', 'chamber', s.temps.chamber) : null),
      h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), TEMP_NOTE));
  };
  render();
  return liveSheet({ title: 'Nozzle & Extruder', content: body }, render);
}

// ---------------------------------------------------------------------------
// Fans
// ---------------------------------------------------------------------------

export function createFanTile() {
  const m = memo();
  const t = tile({ label: 'Fan', onClick: () => openFanSheet(), cls: 'fan-tile' });
  return {
    el: t.el,
    update(state) {
      const on = state?.fans?.on;
      m([on], () => {
        t.value.textContent = !Number.isFinite(on) ? '--' : on === 0 ? 'All off' : `${on} fan${on === 1 ? '' : 's'} on`;
      });
    },
    destroy() {},
  };
}

export function openFanSheet() {
  const body = h('div');
  const render = () => {
    const list = store.state?.fans?.list || [];
    clear(body,
      list.length
        ? h('div', { class: 'info-list' }, list.map((f) => h('div', { class: 'info-row fan-row' },
          h('span', { class: ['info-row-icon', f.percent > 0 && 'spinning'] }, icon('fan', { size: 20 })),
          h('span', { class: 'info-row-label' }, f.name || `Fan ${f.id}`,
            h('span', { class: 'mini-bar' }, h('i', { style: { width: `${Math.max(0, Math.min(100, f.percent || 0))}%` } }))),
          h('span', { class: 'info-row-value' }, f.percent > 0 ? `${Math.round(f.percent)}%` : 'Off'))))
        : h('p', { class: 'sheet-text' }, 'The printer hasn’t reported its fans yet.'),
      h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), 'Fan speeds follow the print file. Ask your agent to change them.'));
  };
  render();
  return liveSheet({ title: 'Fans', content: body }, render);
}

// ---------------------------------------------------------------------------
// Motion
// ---------------------------------------------------------------------------

export function createMotionTile() {
  const t = tile({ label: 'Motion', onClick: () => openMotionSheet(), cls: 'motion-tile' });
  t.value.textContent = 'XYZ';
  return { el: t.el, update() {}, destroy() {} };
}

export function openMotionSheet() {
  return openSheet({
    title: 'Motion',
    content: h('div', null,
      h('div', { class: 'motion-art', 'aria-hidden': 'true' }, icon('motion', { size: 64, stroke: 1.4 })),
      h('p', { class: 'sheet-text' }, 'Moving the toolhead and bed by hand isn’t offered here, so nothing can bump a print by accident.'),
      h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), 'Use the printer’s screen to jog the axes, or ask your agent.')),
  });
}

/** A sheet that re-renders while the live state changes, and stops listening when closed. */
function liveSheet(opts, render) {
  const sheet = openSheet({ ...opts, onClose: () => unsub() });
  const unsub = store.subscribe(() => render(), { immediate: false });
  return sheet;
}
