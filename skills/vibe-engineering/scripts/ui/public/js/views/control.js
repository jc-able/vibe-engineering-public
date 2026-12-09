/**
 * Device Control: printer illustration with temperature chips, then the tiles
 * Speed | Light, Nozzle & Extruder, Heatbed | Chamber, Fan | Motion.
 */
import { h, clear, icon, fmt, store, pageHeader } from '../app.js';
import { printerArt } from '../components/art.js';
import {
  createNozzleCard, createSpeedTile, createLightTile, createTempTile, createFanTile, createMotionTile,
  openNozzleSheet, openTempSheet,
} from '../components/tiles.js';

function activeColor(state) {
  const ams = state?.ams;
  if (!ams?.activeTray) return null;
  for (const u of ams.units || []) {
    const t = (u.trays || []).find((x) => x.id === ams.activeTray || x.active);
    if (t) return t.color;
  }
  return (ams.external || []).find((e) => e.id === ams.activeTray || e.active)?.color || null;
}

function tempChip({ cls, prefix, ic, value, onClick, label }) {
  return h('button', { class: ['temp-chip', cls], type: 'button', onClick, 'aria-label': label },
    prefix ? h('span', { class: 'temp-chip-prefix' }, prefix) : null,
    icon(ic, { size: 18 }),
    h('span', { class: 'temp-chip-val' }, fmt.temp(value?.current)),
    h('span', { class: 'temp-chip-unit' }, `/${fmt.temp(value?.target)}°C`));
}

function createHero() {
  let lastArtKey = '';
  let lastChipKey = '';
  const art = h('div', { class: 'hero-art' });
  const chips = h('div', { class: 'hero-chips' });
  const el = h('div', { class: 'control-hero' }, art, chips);
  return {
    el,
    update(state) {
      const job = state?.job || {};
      const printing = ['RUNNING', 'PAUSE', 'PREPARE'].includes(job.state);
      const color = activeColor(state);
      const lightOn = state?.lights?.chamber !== false;
      const artKey = JSON.stringify([printing, color, lightOn]);
      if (artKey !== lastArtKey) {
        lastArtKey = artKey;
        clear(art, printerArt({ partColor: color, printing, lightOn }));
      }
      const t = state?.temps || {};
      const nozzles = t.nozzles || [];
      const chipKey = JSON.stringify([nozzles.map((n) => [n.side, Math.round(n.current ?? -1), Math.round(n.target ?? -1)]), t.bed && [Math.round(t.bed.current), Math.round(t.bed.target)], t.chamber && [Math.round(t.chamber.current), Math.round(t.chamber.target)]]);
      if (chipKey === lastChipKey) return;
      lastChipKey = chipKey;
      const left = nozzles.length > 1 ? nozzles.find((n) => n.side === 'left') || nozzles[0] : null;
      const right = nozzles.length > 1 ? nozzles.find((n) => n !== left) : null;
      clear(chips,
        nozzles.length > 1
          ? [
            tempChip({ cls: 'pos-tl', prefix: 'L', ic: 'nozzle', value: left, onClick: () => openNozzleSheet(), label: `Left nozzle ${fmt.temp(left?.current)} of ${fmt.temp(left?.target)} degrees` }),
            tempChip({ cls: 'pos-tr', prefix: 'R', ic: 'nozzle', value: right, onClick: () => openNozzleSheet(), label: `Right nozzle ${fmt.temp(right?.current)} of ${fmt.temp(right?.target)} degrees` }),
          ]
          : tempChip({ cls: 'pos-tl', ic: 'nozzle', value: nozzles[0], onClick: () => openNozzleSheet(), label: `Nozzle ${fmt.temp(nozzles[0]?.current)} degrees` }),
        t.chamber ? tempChip({ cls: 'pos-bl', ic: 'chamber', value: t.chamber, onClick: () => openTempSheet('chamber'), label: `Chamber ${fmt.temp(t.chamber.current)} degrees` }) : null,
        tempChip({ cls: 'pos-br', ic: 'bed', value: t.bed, onClick: () => openTempSheet('bed'), label: `Heatbed ${fmt.temp(t.bed?.current)} of ${fmt.temp(t.bed?.target)} degrees` }));
    },
    destroy() {},
  };
}

export function mount(root, ctx) {
  const hero = createHero();
  const speed = createSpeedTile();
  const light = createLightTile();
  const nozzle = createNozzleCard();
  const bed = createTempTile('bed');
  const chamber = createTempTile('chamber');
  const fan = createFanTile();
  const motion = createMotionTile();
  const parts = [hero, speed, light, nozzle, bed, chamber, fan, motion];

  root.append(h('div', { class: 'page page-control' },
    pageHeader({ title: 'Device Control', back: '#/devices', center: true }),
    h('div', { class: 'control-layout' },
      hero.el,
      h('div', { class: 'control-tiles' },
        h('div', { class: 'grid-2' }, speed.el, light.el),
        nozzle.el,
        h('div', { class: 'grid-2' }, bed.el, chamber.el),
        h('div', { class: 'grid-2' }, fan.el, motion.el)))));

  const unsub = ctx.store.subscribe((state) => {
    for (const p of parts) {
      try { p.update(state); } catch (err) { console.error(err); }
    }
  });
  return () => {
    unsub();
    for (const p of parts) p.destroy?.();
  };
}
