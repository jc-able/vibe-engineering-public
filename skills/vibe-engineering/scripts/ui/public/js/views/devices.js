/**
 * Devices (home): printer header, live camera, current job + queue,
 * Device Control summary and Filament. Two columns on desktop.
 */
import { h, clear, icon, fmt, store, openSheet, sectionHead, printerStatus, statusDot, chip } from '../app.js';
import { createCameraCard } from '../components/camera.js';
import { createJobCard } from '../components/job-card.js';
import { createNozzleCard, createSpeedTile, createLightTile } from '../components/tiles.js';
import { createFilamentCard } from '../components/ams.js';

/** Printer name, status line and the alert / device-info buttons. */
export function createPrinterHeader() {
  let lastKey = '';
  const name = h('span', { class: 'printer-name-text' });
  const nameBtn = h('button', { class: 'printer-name', type: 'button', 'aria-haspopup': 'dialog', onClick: () => openPrinterSheet() },
    name, icon('caret', { size: 18, cls: 'printer-caret' }));
  const status = h('div', { class: 'printer-status' });
  const bellDot = h('span', { class: 'notif-dot', hidden: true });
  const bell = h('a', { class: 'icon-btn header-btn', href: '#/alerts', 'aria-label': 'Alerts' }, icon('bell', { size: 24 }), bellDot);
  const info = h('a', { class: 'icon-btn header-btn', href: '#/device', 'aria-label': 'Device info' }, icon('info', { size: 24 }));
  const el = h('header', { class: 'page-header devices-header' },
    h('div', { class: 'page-header-main' }, nameBtn, status),
    h('div', { class: 'page-header-actions' }, bell, info));
  return {
    el,
    update(state) {
      const st = printerStatus(state);
      const alerts = (state?.hms || []).filter((x) => !x.hidden).length;
      const key = JSON.stringify([state?.printer?.name, st, alerts, state?.job?.stage, state?.job?.state]);
      if (key === lastKey) return;
      lastKey = key;
      name.textContent = state?.printer?.name || 'My printer';
      clear(status, statusDot(st.tone), h('span', null, st.label));
      bellDot.hidden = !alerts;
      bell.setAttribute('aria-label', alerts ? `Alerts (${alerts})` : 'Alerts');
    },
    destroy() {},
  };
}

/** "2 × Hardened steel 0.4 mm", or "Left: … · Right: …" when the nozzles differ. */
export function nozzleSummary(nozzles = []) {
  const label = (n) => n.typeLabel || (n.diameter ? `${n.diameter} mm` : '');
  if (!nozzles?.length) return '';
  if (nozzles.length > 1 && nozzles.every((n) => label(n) === label(nozzles[0]))) return `${nozzles.length} × ${label(nozzles[0])}`;
  return nozzles.map((n) => (n.side ? `${n.side === 'left' ? 'Left' : 'Right'}: ` : '') + label(n)).join(' · ');
}

export function openPrinterSheet() {
  const body = h('div');
  const render = () => {
    const s = store.state || {};
    const p = s.printer || {};
    const c = s.connection || {};
    const st = printerStatus(s);
    const row = (label, value) => (value ? h('div', { class: 'info-row' }, h('span', { class: 'info-row-label' }, label), h('span', { class: 'info-row-value' }, value)) : null);
    clear(body,
      h('div', { class: 'printer-sheet-head' },
        h('div', { class: 'printer-sheet-status' }, statusDot(st.tone), st.label),
        c.message ? h('p', { class: 'sheet-text' }, c.message) : null),
      h('div', { class: 'info-list' },
        row('Model', [p.modelName, p.nozzleCount > 1 ? 'dual nozzle' : null].filter(Boolean).join(', ')),
        row('Firmware', p.firmware ? h('span', null, p.firmware, p.updateAvailable ? chip(`${p.updateAvailable} available`, 'info') : null) : null),
        row('Wi-Fi signal', p.wifiSignal),
        row('Nozzles', nozzleSummary(s.nozzles)),
        row('Camera', s.camera ? (s.camera.available ? `On${s.camera.resolution ? `, ${s.camera.resolution}` : ''}` : 'Not available') : null),
        row('Last update', c.lastReportAt ? fmt.ago(c.lastReportAt) : null)),
      h('a', { class: 'btn btn-block', href: '#/device', onClick: () => sheet.close() }, 'Device info & firmware', icon('chevron-right', { size: 18 })));
  };
  render();
  const sheet = openSheet({ title: store.state?.printer?.name || 'Printer', content: body, onClose: () => unsub() });
  const unsub = store.subscribe(render, { immediate: false });
  return sheet;
}

export function mount(root) {
  const header = createPrinterHeader();
  const camera = createCameraCard();
  const job = createJobCard();
  const nozzle = createNozzleCard();
  const speed = createSpeedTile();
  const light = createLightTile();
  const filament = createFilamentCard();
  const parts = [header, camera, job, nozzle, speed, light, filament];

  root.append(h('div', { class: 'page page-wide page-devices' },
    header.el,
    h('div', { class: 'devices-grid' },
      h('div', { class: 'devices-col devices-main' }, camera.el, job.el),
      h('div', { class: 'devices-col devices-side' },
        h('section', { class: 'section', 'aria-label': 'Device Control' },
          sectionHead('Device Control', '#/control'),
          nozzle.el,
          h('div', { class: 'grid-2' }, speed.el, light.el)),
        h('section', { class: 'section', 'aria-label': 'Filament' },
          sectionHead('Filament', '#/filament'),
          filament.el)))));

  const unsub = store.subscribe((state) => {
    for (const p of parts) {
      try { p.update(state); } catch (err) { console.error(err); }
    }
  });
  return () => {
    unsub();
    for (const p of parts) p.destroy?.();
  };
}
