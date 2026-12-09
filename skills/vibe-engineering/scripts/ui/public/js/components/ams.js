/**
 * Filament: extruder chips, AMS units with four spools, external spools and a details sheet.
 *
 *   createFilamentCard() -> { el, update(state), destroy() }   the Devices page card
 *   renderAmsUnit(unit, { onTray })     one unit: title, humidity pill, spools (for the Filament page)
 *   renderExternal(ext, { onTray })     one external spool block
 *   humidityPill(unit)                  drop + "39%" + drying sun
 *   openTraySheet(tray, unit|null)      details: type, brand, colour, remaining, nozzle range
 *   trayTitle(tray)                     'PLA' | 'Empty'
 */
import { h, clear, icon, fmt, openSheet, progressBar, chip } from '../app.js';
import { spoolArt } from './art.js';

export function trayTitle(tray) {
  if (!tray || tray.empty) return 'Empty';
  return tray.type || tray.name || 'Unknown';
}

export function humidityPill(unit) {
  const pct = Number.isFinite(unit?.humidityPct) ? `${Math.round(unit.humidityPct)}%` : null;
  const drying = unit?.drying?.active;
  const title = [pct ? `Humidity ${pct}` : null, drying ? `Drying${unit.drying.remainingMin ? `, ${fmt.minutes(unit.drying.remainingMin)} left` : ''}` : 'Not drying'].filter(Boolean).join(' · ');
  return h('span', { class: ['hum-pill', drying && 'drying'], title, 'aria-label': title },
    h('span', { class: 'hum-drop' }, icon('drop', { size: 16, stroke: 2 })),
    pct ? h('span', { class: 'hum-val' }, pct) : null,
    h('span', { class: 'hum-sep', 'aria-hidden': 'true' }),
    h('span', { class: 'hum-sun' }, icon('sun', { size: 16 })),
    drying && unit.drying.remainingMin ? h('span', { class: 'hum-dry' }, fmt.minutes(unit.drying.remainingMin)) : null);
}

function spoolButton(tray, unit, onTray) {
  const title = trayTitle(tray);
  const label = tray.id || '';
  return h('button', {
    class: ['spool', tray.empty && 'empty', tray.active && 'active'],
    type: 'button',
    'aria-label': `${label}: ${tray.empty ? 'empty' : `${tray.type || ''} ${tray.name && tray.name !== tray.type ? tray.name : ''}`.trim()}${tray.active ? ', in use' : ''}`,
    onClick: () => onTray?.(tray, unit),
  },
  h('span', { class: 'spool-type' }, title),
  h('span', { class: 'spool-gfx' }, spoolArt({ color: tray.color, empty: tray.empty, label, active: tray.active })),
  h('span', { class: 'spool-feed', 'aria-hidden': 'true' }));
}

export function renderAmsUnit(unit, { onTray = openTraySheet, showType = false } = {}) {
  return h('div', { class: 'ams-unit' },
    h('div', { class: 'ams-head' },
      h('div', { class: 'ams-title' }, unit.label || 'AMS', showType && unit.type ? h('small', null, unit.type) : null),
      humidityPill(unit)),
    h('div', { class: ['spools', (unit.trays || []).length === 1 && 'single'] }, (unit.trays || []).map((t) => spoolButton(t, unit, onTray))));
}

export function renderExternal(ext, { onTray = openTraySheet } = {}) {
  const label = 'EXT';
  return h('div', { class: 'ams-unit ext-unit' },
    h('div', { class: 'ams-head' }, h('div', { class: 'ams-title' }, ext.side === 'left' ? 'External spool (left)' : ext.side === 'right' ? 'External spool (right)' : 'External spool')),
    h('div', { class: 'spools single' }, spoolButton({ ...ext, id: label }, null, () => onTray(ext, null))));
}

export function openTraySheet(tray, unit) {
  const name = tray.name && tray.name !== tray.type ? tray.name : null;
  const slot = unit ? tray.id : tray.side === 'left' ? 'External spool, left' : tray.side === 'right' ? 'External spool, right' : 'External spool';
  const rows = [];
  const row = (label, value) => rows.push(h('div', { class: 'info-row' }, h('span', { class: 'info-row-label' }, label), h('span', { class: 'info-row-value' }, value)));
  if (tray.empty) {
    return openSheet({
      title: slot,
      content: h('div', null,
        h('div', { class: 'tray-hero' }, spoolArt({ empty: true, label: unit ? tray.id : 'EXT' })),
        h('p', { class: 'sheet-text center' }, 'This slot is empty.'),
        unit ? h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), 'Load a spool into this slot and the printer reads it automatically when it has a tag.') : null),
    });
  }
  row('Type', tray.type || 'Unknown');
  if (name) row('Brand / name', name);
  if (tray.color) {
    rows.push(h('div', { class: 'info-row' }, h('span', { class: 'info-row-label' }, 'Colour'),
      h('span', { class: 'info-row-value' }, h('span', { class: 'swatch', style: { background: tray.color } }), tray.color.toUpperCase())));
  }
  if (tray.colors?.length > 1) {
    rows.push(h('div', { class: 'info-row' }, h('span', { class: 'info-row-label' }, 'Colours'),
      h('span', { class: 'info-row-value' }, tray.colors.map((c) => h('span', { class: 'swatch', style: { background: c }, title: c })))));
  }
  rows.push(h('div', { class: 'info-row' }, h('span', { class: 'info-row-label' }, 'Remaining'),
    h('span', { class: 'info-row-value' }, Number.isFinite(tray.remain) && tray.remain >= 0
      ? h('span', { class: 'remain' }, progressBar(tray.remain), `${Math.round(tray.remain)}%`)
      : 'Unknown')));
  if (Number.isFinite(tray.tempMin) && Number.isFinite(tray.tempMax) && tray.tempMax > 0) row('Nozzle temperature', `${tray.tempMin}–${tray.tempMax}°C`);
  if (unit) row('Unit', [unit.label, unit.type].filter(Boolean).join(' · '));
  return openSheet({
    title: slot,
    content: h('div', null,
      h('div', { class: 'tray-hero' },
        spoolArt({ color: tray.color, label: unit ? tray.id : 'EXT', active: tray.active }),
        h('div', { class: 'tray-hero-text' },
          h('div', { class: 'tray-hero-type' }, tray.type || 'Filament'),
          name ? h('div', { class: 'tray-hero-name' }, name) : null,
          tray.active ? chip('In use', 'accent') : null)),
      h('div', { class: 'info-list' }, rows)),
  });
}

// ---------------------------------------------------------------------------
// Devices page card
// ---------------------------------------------------------------------------

function unitIcon(selected, slots = 4) {
  const n = Math.max(1, Math.min(4, slots || 4));
  return h('span', { class: ['mini-ams', selected && 'selected'], 'aria-hidden': 'true' },
    Array.from({ length: n }, () => h('i')));
}

export function createFilamentCard() {
  let selection = null; // {kind:'unit'|'ext', id}
  let userPicked = false;
  let lastKey = '';
  let state = null;
  const chips = h('div', { class: 'ext-chips' });
  const content = h('div', { class: 'filament-content' });
  const el = h('section', { class: 'card filament-card', 'aria-label': 'Filament' }, chips, content);

  function sideItems(ams, side) {
    const units = (ams.units || []).filter((u) => (u.side || null) === side);
    const exts = (ams.external || []).filter((e) => (e.side || null) === side);
    return { units, exts };
  }

  function defaultSelection(ams) {
    const units = ams.units || [];
    const activeUnit = units.find((u) => u.trays?.some((t) => t.active || t.id === ams.activeTray));
    if (activeUnit) return { kind: 'unit', id: activeUnit.id };
    const activeExt = (ams.external || []).find((e) => e.active || e.id === ams.activeTray);
    if (activeExt) return { kind: 'ext', id: activeExt.id };
    if (units[0]) return { kind: 'unit', id: units[0].id };
    if (ams.external?.[0]) return { kind: 'ext', id: ams.external[0].id };
    return null;
  }

  function validSelection(ams) {
    if (!selection) return false;
    if (selection.kind === 'unit') return (ams.units || []).some((u) => u.id === selection.id);
    return (ams.external || []).some((e) => e.id === selection.id);
  }

  function pick(sel) {
    selection = sel;
    userPicked = true;
    lastKey = '';
    render();
  }

  function sideChip(ams, side, label) {
    const { units, exts } = sideItems(ams, side);
    if (!units.length && !exts.length) return null;
    const hasSel = (selection?.kind === 'unit' && units.some((u) => u.id === selection.id)) || (selection?.kind === 'ext' && exts.some((e) => e.id === selection.id));
    return h('div', { class: ['ext-chip', hasSel && 'has-selection'] },
      h('div', { class: 'ext-chip-label' }, label),
      h('div', { class: 'ext-chip-items' },
        units.map((u) => h('button', {
          class: ['ext-item', selection?.kind === 'unit' && selection.id === u.id && 'selected'], type: 'button',
          'aria-pressed': String(selection?.kind === 'unit' && selection.id === u.id),
          'aria-label': `${label}: ${u.label || 'AMS'}`, title: u.label,
          onClick: () => pick({ kind: 'unit', id: u.id }),
        }, unitIcon(selection?.kind === 'unit' && selection.id === u.id, (u.trays || []).length), units.length > 1 ? h('span', { class: 'ext-item-text' }, (u.label || '').replace(/^AMS-?/, '')) : null)),
        exts.map((e) => h('button', {
          class: ['ext-item', 'ext-item-ext', selection?.kind === 'ext' && selection.id === e.id && 'selected'], type: 'button',
          'aria-pressed': String(selection?.kind === 'ext' && selection.id === e.id),
          'aria-label': `${label}: external spool`,
          onClick: () => pick({ kind: 'ext', id: e.id }),
        }, h('span', { class: 'mini-ext', style: !e.empty && e.color ? { '--c': e.color } : null, 'aria-hidden': 'true' }), h('span', { class: 'ext-item-text' }, 'EXT')))));
  }

  function render() {
    const ams = state?.ams || { units: [], external: [] };
    const dual = (state?.temps?.nozzles || []).length > 1;
    const key = JSON.stringify([ams, dual, selection]);
    if (key === lastKey) return;
    lastKey = key;

    if (!userPicked || !validSelection(ams)) selection = defaultSelection(ams);
    const units = ams.units || [];
    const exts = ams.external || [];

    if (!units.length && !exts.length) {
      clear(chips);
      chips.hidden = true;
      clear(content, h('div', { class: 'filament-empty' }, icon('spool', { size: 28, stroke: 1.5 }),
        h('span', null, state?.connection?.status === 'online' ? 'No filament information yet.' : 'Filament shows up when the printer is online.')));
      return;
    }

    if (dual) {
      chips.hidden = false;
      clear(chips, sideChip(ams, 'left', 'Left'), sideChip(ams, 'right', 'Right'),
        // Units or spools without a side still need a way in.
        sideChip(ams, null, 'Other'));
      const sel = selection;
      if (sel?.kind === 'unit') {
        const unit = units.find((u) => u.id === sel.id);
        clear(content, unit ? renderAmsUnit(unit) : null);
      } else if (sel?.kind === 'ext') {
        const ext = exts.find((e) => e.id === sel.id);
        clear(content, ext ? renderExternal(ext) : null);
      } else clear(content);
    } else {
      // Single nozzle: every unit, then the external spool.
      chips.hidden = true;
      clear(chips);
      clear(content, units.map((u) => renderAmsUnit(u)), exts.map((e) => renderExternal(e)));
    }
  }

  return {
    el,
    update(next) { state = next; render(); },
    destroy() {},
  };
}
