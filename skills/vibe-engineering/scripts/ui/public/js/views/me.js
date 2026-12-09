/**
 * Me (#/me) and its pages: Printing History (#/history), Print Queue (#/queue),
 * Filament (#/filament), Device info & firmware (#/device), Alerts (#/alerts),
 * Settings (#/settings), Notifications (#/notifications), Open on your phone (#/phone),
 * Away from home (#/away), LAN Only and cloud (#/cloud) and About (#/about).
 * "Run in background" opens a sheet from the Me list.
 */
import {
  h, clear, icon, fmt, store, router, getJSON, postJSON, toast, openSheet, confirmSheet,
  pageHeader, listRow, emptyState, chip, progressBar, thumbImg, toggleSwitch, spinner, skeleton,
  printerStatus, statusDot, logoImg, getTheme, setTheme,
  browserNotifySupported, browserNotifyOn, setBrowserNotify,
} from '../app.js';
import { renderAmsUnit, renderExternal, openTraySheet, trayTitle } from '../components/ams.js';
import { printerArt } from '../components/art.js';
import { openVideoPlayer, mediaUrlFor, downloadUrlFor } from '../components/video-player.js';
import { openPrintDialog } from '../components/print-dialog.js';

const CLI = 'node ~/.vibe-engineering/bin/vibe.mjs';
const BUSY = new Set(['RUNNING', 'PAUSE', 'PREPARE']);
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      // Phones on plain http: fall back to a hidden text field.
      const ta = h('textarea', { class: 'copy-buffer', readonly: true, 'aria-hidden': 'true' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (!ok) throw new Error('copy refused');
    }
    toast('Copied.', 'ok', { timeout: 1800 });
  } catch {
    toast('Couldn’t copy. Select the text and copy it yourself.', 'warn');
  }
}

function codeLine(text, { label } = {}) {
  return h('div', { class: 'code-line' },
    h('code', { class: 'code-text' }, text),
    h('button', { class: 'icon-btn code-copy', type: 'button', 'aria-label': label || 'Copy', title: 'Copy', onClick: () => copyText(text) }, icon('copy', { size: 18 })));
}

function infoRow(label, value, { icon: ic, sub } = {}) {
  if (value == null || value === '') return null;
  return h('div', { class: 'info-row' },
    ic ? h('span', { class: 'info-row-icon' }, icon(ic, { size: 20 })) : null,
    h('span', { class: 'info-row-label' }, label, sub ? h('small', null, sub) : null),
    h('span', { class: 'info-row-value' }, value));
}

function section(title, ...children) {
  return h('section', { class: 'section me-section' }, title ? h('h2', { class: 'me-section-title' }, title) : null, ...children);
}

function card(...children) {
  return h('div', { class: 'card me-card' }, ...children);
}

function subHeader(ctx, title, extra = {}) {
  // History and Queue are top-level links in the desktop sidebar: no Back arrow there.
  const topLevel = ['history', 'queue'].includes(ctx.route) && window.matchMedia?.('(min-width: 1100px)').matches;
  return pageHeader({ title, back: topLevel ? false : '#/me', ...extra });
}

function liveSubscribe(ctx, keyOf, render) {
  let last = null;
  const unsub = store.subscribe((s) => {
    const key = JSON.stringify(keyOf(s));
    if (key === last) return;
    last = key;
    render(s);
  });
  ctx.onCleanup(unsub);
}

function wifiLabel(signal) {
  const n = Number.parseInt(String(signal ?? ''), 10);
  if (!Number.isFinite(n)) return signal || null;
  const word = n >= -55 ? 'Excellent' : n >= -67 ? 'Good' : n >= -75 ? 'Fair' : 'Weak';
  return `${word} (${n} dBm)`;
}

function storageBar(freeKb, totalKb) {
  if (!isNum(freeKb) || !isNum(totalKb) || totalKb <= 0) return null;
  const used = Math.max(0, totalKb - freeKb);
  const pct = (used / totalKb) * 100;
  return h('span', { class: 'storage' },
    h('span', { class: 'storage-text' }, `${fmt.bytes(freeKb * 1024)} free of ${fmt.bytes(totalKb * 1024)}`),
    progressBar(pct, { tone: pct > 90 ? 'danger' : pct > 75 ? 'warn' : null }));
}

const onOff = (v) => (v == null ? null : v ? 'On' : 'Off');

/** "54min", "4h 36min"; seconds only for very short prints. */
const printDuration = (sec) => (!isNum(sec) ? null : sec < 60 ? fmt.duration(sec) : fmt.minutes(sec / 60));

// ---------------------------------------------------------------------------
// Run in background (sheet)
// ---------------------------------------------------------------------------

export function openServiceSheet() {
  const body = h('div', { class: 'service-sheet' }, skeleton({ lines: 3 }));
  const sheet = openSheet({ title: 'Run in background', content: body });
  store.loadSettings(true).then((s) => {
    const sv = s?.service || {};
    const lan = !!s?.lan?.enabled;
    const status = !sv.supported
      ? chip('Not supported here', 'muted')
      : sv.running ? chip('Running', 'accent') : sv.installed ? chip('Installed, not running', 'warn') : chip('Not installed', 'muted');
    clear(body,
      h('p', { class: 'sheet-text' }, 'Keep the dashboard running after you close the terminal and start it again when you log in, so it can record time-lapses and your phone can always reach it.'),
      h('div', { class: 'info-list' },
        infoRow('Status', status),
        sv.label ? infoRow('Service name', sv.label) : null,
        sv.file ? infoRow('File', h('span', { class: 'mono' }, sv.file)) : null),
      sv.error ? h('p', { class: 'sheet-note' }, icon('warning', { size: 16 }), sv.error) : null,
      sv.supported === false && !sv.error ? h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), 'Background service works on macOS (launchd) and Linux (systemd).') : null,
      h('h3', { class: 'sheet-h' }, sv.installed ? 'Commands' : 'Install it'),
      sv.installed
        ? h('div', { class: 'code-list' },
          h('div', { class: 'code-label' }, 'Check it'), codeLine(`${CLI} ui service status`, { label: 'Copy the status command' }),
          h('div', { class: 'code-label' }, 'Remove it'), codeLine(`${CLI} ui service uninstall`, { label: 'Copy the uninstall command' }))
        : h('div', { class: 'code-list' },
          h('div', { class: 'code-label' }, 'This computer only'), codeLine(`${CLI} ui service install`, { label: 'Copy the install command' }),
          h('div', { class: 'code-label' }, 'Also for phones on your Wi-Fi'), codeLine(`${CLI} ui service install --lan`, { label: 'Copy the LAN install command' })),
      h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), lan ? 'Run it in a terminal on this computer, or ask your agent to do it.' : 'Run it in a terminal on this computer, or ask your agent to do it. Add --lan to open the dashboard on your phone.'));
  }).catch((err) => clear(body, h('p', { class: 'sheet-text' }, err.message)));
  return sheet;
}

// ---------------------------------------------------------------------------
// #/me
// ---------------------------------------------------------------------------

function mountMe(root, ctx) {
  const head = h('div', { class: 'me-head' });
  const shortcuts = h('div', { class: 'card me-shortcuts' });
  const list = h('div', { class: 'list me-list' });
  const bellBadge = h('span', { class: 'count-badge', hidden: true });
  const page = h('div', { class: 'page page-me' },
    h('header', { class: 'page-header me-topbar' },
      h('div', { class: 'page-header-main' }),
      h('div', { class: 'page-header-actions' },
        h('a', { class: 'icon-btn', href: '#/phone', 'aria-label': 'Open on your phone', title: 'Open on your phone' }, icon('qr', { size: 24 })),
        h('a', { class: 'icon-btn', href: '#/alerts', 'aria-label': 'Alerts', title: 'Alerts' }, icon('bell', { size: 24 }), bellBadge))),
    head, shortcuts, list);
  root.append(page);

  function render(s) {
    const p = s?.printer || {};
    const st = printerStatus(s);
    const alerts = (s?.hms || []).filter((x) => !x.hidden).length;
    const queued = s?.queueCount || 0;
    const settings = store.settings;
    bellBadge.hidden = !alerts;
    bellBadge.textContent = String(alerts);

    clear(head, h('a', { class: 'me-profile', href: '#/device' },
      h('span', { class: 'me-avatar' }, logoImg(52)),
      h('span', { class: 'me-profile-text' },
        h('span', { class: 'me-name' }, 'Vibe Engineering'),
        h('span', { class: 'me-handle' }, [p.name || 'No printer yet', p.modelName].filter(Boolean).join(' · ')),
        h('span', { class: 'me-status' }, statusDot(st.tone), st.label, s?.job && BUSY.has(s.job.state) && isNum(s.job.percent) ? ` · ${Math.round(s.job.percent)}%` : '')),
      icon('chevron-right', { size: 22, cls: 'me-chev' })));

    const tile = (href, ic, label, badge) => h('a', { class: 'me-shortcut', href },
      h('span', { class: 'me-shortcut-icon' }, icon(ic, { size: 28, stroke: 1.6 }), badge ? h('span', { class: 'count-badge' }, String(badge)) : null),
      h('span', { class: 'me-shortcut-label' }, label));
    clear(shortcuts,
      tile('#/history', 'history', 'Printing History'),
      tile('#/queue', 'queue', 'Print Queue', queued),
      tile('#/files?tab=timelapse', 'timelapse', 'Timelapses'),
      tile('#/filament', 'spool', 'Filament'));

    const lan = settings?.lan;
    const service = settings?.service;
    clear(list,
      listRow({
        icon: 'info',
        title: 'Device info & firmware',
        sub: [p.modelName, p.firmware].filter(Boolean).join(' · ') || 'Model, firmware, storage',
        href: '#/device',
        right: p.updateAvailable ? chip('Update', 'info') : null,
      }),
      listRow({ icon: 'bell', title: 'Alerts', sub: alerts ? `${alerts} to look at` : 'No alerts right now', href: '#/alerts', badge: alerts || null }),
      listRow({ icon: 'settings', title: 'Settings', sub: 'Time-lapse, camera, theme', href: '#/settings' }),
      listRow({ icon: 'bell', title: 'Notifications', sub: notifySummary(settings), href: '#/notifications' }),
      listRow({ icon: 'phone', title: 'Open on your phone', sub: lan ? (lan.enabled ? 'Scan the QR code to open it on your phone' : 'Phone access is off') : 'Scan a QR code on your phone', href: '#/phone' }),
      listRow({ icon: 'wifi', title: 'Away from home', sub: 'Check on prints from anywhere, without cloud mode', href: '#/away' }),
      listRow({ icon: 'lock', title: 'LAN Only and cloud', sub: 'What works locally, and the few times to switch', href: '#/cloud' }),
      listRow({
        icon: 'power',
        title: 'Run in background',
        sub: service ? (service.running ? 'Running as a background service' : service.installed ? 'Installed, not running' : 'Keep the dashboard running after you log out') : 'Keep the dashboard running',
        onClick: () => openServiceSheet(),
      }),
      listRow({ icon: 'sparkle', title: 'About', sub: settings?.version ? `Version ${settings.version}` : 'Version and credits', href: '#/about' }));
  }

  liveSubscribe(ctx, (s) => [s?.printer, s?.hms?.filter((x) => !x.hidden).length, s?.queueCount, printerStatus(s), s?.job?.state, Math.round(s?.job?.percent ?? -1)], render);
  ctx.onCleanup(store.on('settings', () => render(store.state)));
  store.loadSettings().catch(() => {});
}

// ---------------------------------------------------------------------------
// #/history
// ---------------------------------------------------------------------------

const RESULT = {
  finished: { label: 'Finished', tone: 'accent' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
};

function mountHistory(root, ctx) {
  const body = h('div', { class: 'history-body' });
  root.append(h('div', { class: 'page page-history' }, subHeader(ctx, 'Printing History'), body));
  let filter = ['finished', 'failed', 'cancelled'].includes(ctx.params.result) ? ctx.params.result : 'all';
  let entries = null;

  function stats(list) {
    const ended = list.filter((e) => e.result);
    const finished = ended.filter((e) => e.result === 'finished').length;
    const time = list.reduce((sum, e) => sum + (isNum(e.durationSec) ? e.durationSec : 0), 0);
    const tile = (value, label) => h('div', { class: 'stat-tile' }, h('div', { class: 'stat-val' }, value), h('div', { class: 'stat-label' }, label));
    return h('div', { class: 'stat-row' },
      tile(String(list.length), list.length === 1 ? 'Print' : 'Prints'),
      tile(ended.length ? `${Math.round((finished / ended.length) * 100)}%` : '—', 'Finished'),
      tile(time ? fmt.hours(time) : '—', 'Printing time'));
  }

  function row(e) {
    const r = RESULT[e.result];
    const sub = [
      e.endedAt ? fmt.time(e.endedAt) : e.startedAt ? `Started ${fmt.time(e.startedAt)}` : null,
      printDuration(e.durationSec),
      e.plate ? `Plate ${e.plate}` : null,
      e.result === 'failed' && isNum(e.layers) && isNum(e.totalLayers) ? `Layer ${e.layers}/${e.totalLayers}` : null,
    ].filter(Boolean).join(' · ');
    const play = e.timelapseId
      ? h('button', {
        class: 'icon-btn hist-play', type: 'button', 'aria-label': `Play the time-lapse of ${e.name}`, title: 'Play the time-lapse',
        onClick: () => openVideoPlayer({ name: e.name, mediaUrl: mediaUrlFor(e.timelapseId), downloadUrl: downloadUrlFor(e.timelapseId), thumbUrl: e.thumbUrl, mtime: e.endedAt }),
      }, icon('play', { size: 20 }))
      : null;
    return h('div', { class: 'hist-row' },
      thumbImg(e.thumbUrl, { cls: 'hist-thumb', icon: 'cube' }),
      h('div', { class: 'hist-main' },
        h('div', { class: 'hist-name', title: e.name }, e.name || 'Untitled print'),
        h('div', { class: 'hist-sub' }, r ? chip(r.label, r.tone) : e.source === 'timelapse' ? chip('Time-lapse', 'info') : chip('Unknown', 'muted'), sub ? h('span', null, sub) : null)),
      play);
  }

  function render() {
    if (entries === null) { clear(body, skeleton({ height: 76 }), h('div', { class: 'list-skel' }, skeleton({ lines: 4 }))); return; }
    if (!entries.length) {
      clear(body, emptyState({ icon: 'history', title: 'No prints yet', text: 'Prints show up here once the dashboard has seen them start and finish. Keep it running (Me → Run in background) so nothing is missed.' }));
      return;
    }
    const list = filter === 'all' ? entries : entries.filter((e) => e.result === filter);
    const groups = new Map();
    for (const e of list) {
      const label = fmt.dayLabel(e.endedAt || e.startedAt) || 'Earlier';
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(e);
    }
    const filters = h('div', { class: 'chip-filters', role: 'tablist', 'aria-label': 'Filter by result' },
      [['all', 'All'], ['finished', 'Finished'], ['failed', 'Failed'], ['cancelled', 'Cancelled']].map(([v, label]) => h('button', {
        class: ['filter-chip', filter === v && 'active'], type: 'button', role: 'tab', 'aria-selected': String(filter === v),
        onClick: () => { filter = v; router.updateParams({ result: v === 'all' ? null : v }); render(); },
      }, label)));
    clear(body,
      stats(entries),
      filters,
      list.length
        ? [...groups].map(([label, items]) => h('section', { class: 'hist-group' }, h('h2', { class: 'hist-day' }, label), h('div', { class: 'card hist-card' }, items.map(row))))
        : h('p', { class: 'muted-note' }, 'No prints with this result.'));
  }

  async function load() {
    try {
      const res = await getJSON('/api/history', { signal: ctx.signal });
      entries = (Array.isArray(res) ? res : res?.entries || []).slice().sort((a, b) => String(b.endedAt || b.startedAt || '').localeCompare(String(a.endedAt || a.startedAt || '')));
    } catch (err) {
      if (err.name === 'AbortError') return;
      clear(body, emptyState({ icon: 'warning', title: 'Couldn’t load the history', text: err.message, action: h('button', { class: 'btn btn-primary', type: 'button', onClick: () => { entries = null; render(); load(); } }, 'Try again') }));
      return;
    }
    render();
  }
  render();
  load();
  // A finished job appears in the history: reload when the printer goes idle.
  let lastState = store.state?.job?.state;
  ctx.onCleanup(store.subscribe((s) => {
    const now = s?.job?.state;
    if (lastState && BUSY.has(lastState) && !BUSY.has(now)) setTimeout(load, 3000);
    lastState = now;
  }, { immediate: false }));
}

// ---------------------------------------------------------------------------
// #/queue
// ---------------------------------------------------------------------------

const QSTATUS = {
  queued: { label: 'Queued', tone: 'muted' },
  printing: { label: 'Printing', tone: 'warn' },
  done: { label: 'Done', tone: 'accent' },
  failed: { label: 'Failed', tone: 'danger' },
};

function mountQueue(root, ctx) {
  const body = h('div', { class: 'queue-body' });
  const sub = h('span');
  root.append(h('div', { class: 'page page-queue' }, subHeader(ctx, 'Print Queue', { sub }), body));
  let jobs = null;
  let busyIds = new Set();

  async function op(payload, job) {
    busyIds.add(job.id);
    render();
    try {
      const res = await postJSON('/api/queue', payload, { signal: ctx.signal });
      toast(res?.message || 'Queue updated.', 'ok');
    } catch (err) {
      if (err.name === 'AbortError') return;
      toast(err.message, 'error');
    }
    busyIds.delete(job.id);
    await load();
  }

  // Positions are 1-based over the whole queue file (finished jobs included).
  function move(job, dir) {
    const active = jobs.filter((j) => j.status !== 'done');
    const i = active.indexOf(job);
    const neighbour = active[i + dir];
    if (!neighbour) return;
    const position = jobs.indexOf(neighbour) + 1;
    op({ op: 'move', id: job.id, position }, job);
  }

  async function remove(job) {
    const ok = await confirmSheet({ title: 'Remove this job?', body: `“${job.name}” leaves the queue. The file stays on this computer.`, confirmText: 'Remove', danger: true });
    if (ok) op({ op: 'remove', id: job.id }, job);
  }

  function jobRow(job, i, active) {
    const s = QSTATUS[job.status] || { label: job.status || 'Unknown', tone: 'muted' };
    const printerBusy = BUSY.has(store.state?.job?.state);
    const working = busyIds.has(job.id);
    const meta = [
      job.copies > 1 ? `${job.printed || 0}/${job.copies} printed` : null,
      job.plate ? `Plate ${job.plate}` : null,
      isNum(job.printTimeSec) ? fmt.hours(job.printTimeSec) : null,
      isNum(job.weightG) ? fmt.grams(job.weightG) : null,
    ].filter(Boolean).join(' · ');
    const isActive = job.status !== 'done';
    return h('div', { class: ['qjob', !isActive && 'done'] },
      thumbImg(job.thumbUrl, { cls: 'qjob-thumb', icon: 'cube' }),
      h('div', { class: 'qjob-main' },
        h('div', { class: 'qjob-name', title: job.name }, job.name || 'Untitled'),
        h('div', { class: 'qjob-sub' }, chip(s.label, s.tone), meta ? h('span', null, meta) : null),
        job.status === 'done' && job.finishedAt ? h('div', { class: 'qjob-when' }, `Finished ${fmt.dayLabel(job.finishedAt).toLowerCase() === 'today' ? `today, ${fmt.time(job.finishedAt)}` : fmt.dateTime(job.finishedAt)}`) : null,
        job.notes ? h('div', { class: 'qjob-when' }, job.notes) : null),
      isActive && job.status !== 'printing' ? h('button', {
        class: 'btn btn-sm btn-primary qjob-start', type: 'button',
        disabled: working || printerBusy || job.status !== 'queued',
        title: job.status === 'printing' ? 'This job is printing' : printerBusy ? 'The printer is busy' : 'Start this print',
        onClick: () => openPrintDialog({ queueId: job.id }),
      }, 'Start') : null,
      isActive ? h('div', { class: 'qjob-tools' },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Move ${job.name} up`, disabled: working || i === 0, onClick: () => move(job, -1) }, icon('arrow-up', { size: 20 })),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Move ${job.name} down`, disabled: working || i >= active.length - 1, onClick: () => move(job, 1) }, icon('arrow-down', { size: 20 })),
        h('button', { class: 'icon-btn danger-btn', type: 'button', 'aria-label': `Remove ${job.name}`, disabled: working || job.status === 'printing', title: job.status === 'printing' ? 'A printing job can’t be removed' : 'Remove from the queue', onClick: () => remove(job) }, working ? spinner(18) : icon('trash', { size: 20 }))) : null);
  }

  function render() {
    if (jobs === null) { clear(body, h('div', { class: 'card' }, skeleton({ lines: 4 }))); return; }
    const active = jobs.filter((j) => j.status !== 'done');
    const done = jobs.filter((j) => j.status === 'done');
    const waiting = active.filter((j) => j.status === 'queued').length;
    sub.textContent = waiting ? `${waiting} waiting` : active.length ? 'Nothing waiting' : '';
    if (!jobs.length || (!active.length && !done.length)) {
      clear(body, emptyState({ icon: 'queue', title: 'Nothing queued', text: 'Use Add to queue on a model, or ask your agent to queue prints. You only clear the plate between jobs.', action: h('a', { class: 'btn btn-primary', href: '#/models' }, icon('cube', { size: 18 }), 'Browse your models') }));
      return;
    }
    const printerBusy = BUSY.has(store.state?.job?.state);
    clear(body,
      printerBusy && waiting ? h('p', { class: 'sheet-note queue-note' }, icon('info', { size: 16 }), 'The printer is busy. Start the next job when it finishes and the plate is clear.') : null,
      active.length ? h('div', { class: 'card qjob-card' }, active.map((j, i) => jobRow(j, i, active))) : h('p', { class: 'muted-note' }, 'Nothing waiting. Finished jobs are below.'),
      done.length ? h('details', { class: 'me-details' },
        h('summary', null, h('span', null, `Finished (${done.length})`), icon('chevron-down', { size: 20, cls: 'details-chev' })),
        h('div', { class: 'card qjob-card' }, done.map((j, i) => jobRow(j, i, done)))) : null);
  }

  async function load() {
    try {
      const res = await getJSON('/api/queue', { signal: ctx.signal });
      jobs = Array.isArray(res) ? res : res?.jobs || [];
    } catch (err) {
      if (err.name === 'AbortError') return;
      clear(body, emptyState({ icon: 'warning', title: 'Couldn’t load the queue', text: err.message, action: h('button', { class: 'btn btn-primary', type: 'button', onClick: () => { jobs = null; render(); load(); } }, 'Try again') }));
      return;
    }
    render();
  }

  render();
  load();
  let seen = { q: store.state?.queueCount, s: store.state?.job?.state };
  ctx.onCleanup(store.subscribe((s) => {
    const now = { q: s?.queueCount, s: s?.job?.state };
    if (now.q !== seen.q) load();
    else if (BUSY.has(now.s) !== BUSY.has(seen.s) && jobs) render();
    seen = now;
  }, { immediate: false }));
}

// ---------------------------------------------------------------------------
// #/filament
// ---------------------------------------------------------------------------

function unitDetails(unit) {
  const trays = unit.trays || [];
  return h('div', { class: 'card fil-card' },
    renderAmsUnit(unit, { showType: true }),
    h('div', { class: 'info-list fil-facts' },
      infoRow('Humidity', isNum(unit.humidityPct) ? `${Math.round(unit.humidityPct)}%${isNum(unit.humidityLevel) ? ` · level ${unit.humidityLevel} of 5` : ''}` : null, { icon: 'drop' }),
      infoRow('Temperature', isNum(unit.tempC) ? `${unit.tempC}°C` : null, { icon: 'thermometer' }),
      infoRow('Drying', unit.drying?.active ? `On${unit.drying.remainingMin ? `, ${fmt.minutes(unit.drying.remainingMin)} left` : ''}` : 'Off', { icon: 'sun' })),
    h('div', { class: 'tray-list' }, trays.map((t) => h('button', { class: ['tray-row', t.active && 'active'], type: 'button', onClick: () => openTraySheet(t, unit) },
      h('span', { class: 'tray-id' }, t.id),
      h('span', { class: 'swatch', style: !t.empty && t.color ? { background: t.color } : null }),
      h('span', { class: 'tray-main' },
        h('span', { class: 'tray-type' }, trayTitle(t), t.active ? chip('In use', 'accent') : null),
        !t.empty && t.name && t.name !== t.type ? h('span', { class: 'tray-name' }, t.name) : null),
      h('span', { class: 'tray-remain' }, t.empty ? '' : isNum(t.remain) && t.remain >= 0 ? `${Math.round(t.remain)}%` : '—'),
      icon('chevron-right', { size: 18, cls: 'list-row-chev' })))));
}

function mountFilament(root, ctx) {
  const body = h('div', { class: 'filament-body' });
  root.append(h('div', { class: 'page page-filament' }, subHeader(ctx, 'Filament'), body));
  liveSubscribe(ctx, (s) => [s?.ams, s?.temps?.nozzles?.length, s?.connection?.status], (s) => {
    const ams = s?.ams || { units: [], external: [] };
    const units = ams.units || [];
    const exts = ams.external || [];
    if (!units.length && !exts.length) {
      clear(body, emptyState({ icon: 'spool', title: s?.connection?.status === 'online' ? 'No filament information yet' : 'The printer is offline', text: 'AMS units and external spools show up here when the printer reports them.' }));
      return;
    }
    const dual = (s?.temps?.nozzles || []).length > 1;
    const extCard = (e) => h('div', { class: 'card fil-card' }, renderExternal(e),
      h('div', { class: 'info-list fil-facts' },
        infoRow('Filament', e.empty ? 'Empty' : [e.type, e.name && e.name !== e.type ? e.name : null].filter(Boolean).join(' · '), { icon: 'spool' }),
        !e.empty && e.color ? infoRow('Colour', h('span', null, h('span', { class: 'swatch', style: { background: e.color } }), ` ${e.color.toUpperCase()}`)) : null));
    if (dual) {
      const side = (key, label) => {
        const us = units.filter((u) => u.side === key);
        const es = exts.filter((e) => e.side === key);
        if (!us.length && !es.length) return null;
        return section(label, us.map(unitDetails), es.map(extCard));
      };
      const other = [...units.filter((u) => !u.side), ...exts.filter((e) => !e.side)];
      clear(body, side('left', 'Left nozzle'), side('right', 'Right nozzle'),
        other.length ? section('Other', units.filter((u) => !u.side).map(unitDetails), exts.filter((e) => !e.side).map(extCard)) : null);
    } else {
      clear(body, section(null, units.map(unitDetails), exts.map(extCard)));
    }
  });
}

// ---------------------------------------------------------------------------
// #/device
// ---------------------------------------------------------------------------

function mountDevice(root, ctx) {
  const body = h('div', { class: 'device-body' });
  root.append(h('div', { class: 'page page-device' }, subHeader(ctx, 'Device Info'), body));
  const render = () => {
    const s = store.state || {};
    const p = s.printer || {};
    const cfg = store.settings?.printer || {};
    const st = printerStatus(s);
    const c = s.connection || {};
    const storage = s.storage || {};
    const xcam = s.xcam || {};
    const cam = s.camera || {};
    const modules = (p.modules || []).filter((m) => m && (m.product || m.name));
    const nozzles = (s.nozzles || []).filter((n) => n && (n.typeLabel || n.diameter || n.type));
    clear(body,
      h('div', { class: 'card device-hero' },
        h('div', { class: 'device-art' }, printerArt({ printing: BUSY.has(s.job?.state), lightOn: s.lights?.chamber !== false })),
        h('div', { class: 'device-hero-text' },
          h('div', { class: 'device-name' }, p.name || cfg.name || 'Printer'),
          h('div', { class: 'device-model' }, (p.modelName || cfg.modelName) ? `Bambu Lab ${p.modelName || cfg.modelName}` : 'No printer model yet'),
          h('div', { class: 'device-status' }, statusDot(st.tone), st.label),
          p.updateAvailable ? chip(`Firmware ${p.updateAvailable} available`, 'info') : null)),
      section('Printer', card(h('div', { class: 'info-list' },
        infoRow('Model', [p.modelName || cfg.modelName, p.nozzleCount > 1 ? 'dual nozzle' : null].filter(Boolean).join(', '), { icon: 'printer' }),
        infoRow('Firmware', p.firmware ? h('span', null, p.firmware, p.updateAvailable ? chip('Update', 'info') : chip('Up to date', 'accent')) : null, { icon: 'refresh', sub: p.updateAvailable ? `${p.updateAvailable} is ready` : null }),
        infoRow('Wi-Fi signal', wifiLabel(p.wifiSignal), { icon: 'wifi' }),
        infoRow('Address', cfg.host, { icon: 'link' }),
        infoRow('Serial number', cfg.serialMasked, { icon: 'lock' }),
        infoRow('Last report', c.lastReportAt ? fmt.ago(c.lastReportAt) : c.status === 'online' ? 'Just now' : null, { icon: 'clock' }),
        c.message && c.status !== 'online' ? infoRow('Connection', c.message, { icon: 'warning' }) : null)),
        p.updateAvailable ? h('p', { class: 'card-note' }, 'You can update without leaving LAN Only mode. ', h('a', { href: '#/cloud' }, 'How to update')) : null),
      nozzles.length ? section('Nozzles', card(h('div', { class: 'info-list' }, nozzles.map((n) => infoRow(n.side === 'left' ? 'Left nozzle' : n.side === 'right' ? 'Right nozzle' : 'Nozzle', n.typeLabel || (n.diameter ? `${n.diameter} mm` : '—'), { icon: 'nozzle', sub: n.type || null }))))) : null,
      modules.length ? section('Modules', card(h('div', { class: 'info-list' }, modules.map((m) => infoRow(m.product || m.name, m.sw || '—', { icon: /ams/i.test(m.product || '') ? 'ams' : m.name === 'ota' ? 'printer' : 'layers', sub: m.hw ? `Hardware ${m.hw}` : null }))))) : null,
      (isNum(storage.internalTotalKb) || isNum(storage.externalTotalKb)) ? section('Storage', card(h('div', { class: 'info-list' },
        infoRow('Printer storage', storageBar(storage.internalFreeKb, storage.internalTotalKb), { icon: 'files' }),
        infoRow('USB drive / SD card', storageBar(storage.externalFreeKb, storage.externalTotalKb), { icon: 'files' })))) : null,
      Object.values(xcam).some((v) => v != null) ? section('AI detection', card(h('div', { class: 'info-list' },
        infoRow('Spaghetti detection', onOff(xcam.spaghetti)),
        infoRow('First layer inspection', onOff(xcam.firstLayer)),
        infoRow('Build plate marker', onOff(xcam.buildplateMarker)),
        infoRow('Pause sensitivity', xcam.haltSensitivity ? xcam.haltSensitivity[0].toUpperCase() + xcam.haltSensitivity.slice(1) : null)),
      h('p', { class: 'card-note' }, 'Change these on the printer’s screen.'))) : null,
      section('Camera', card(h('div', { class: 'info-list' },
        infoRow('Camera', cam.available ? 'Available' : cam.available === false ? 'Not available' : null, { icon: 'camera', sub: cam.available === false ? 'Turn on LAN Only Liveview on the printer.' : null }),
        infoRow('Resolution', cam.resolution, { icon: 'video' }),
        infoRow('Printer time-lapse', onOff(cam.timelapseEnabled), { icon: 'timelapse' })))));
  };
  liveSubscribe(ctx, (s) => [s?.printer, s?.connection?.status, s?.connection?.message, s?.nozzles, s?.storage, s?.xcam, s?.camera, s?.job?.state, s?.lights?.chamber, Math.floor(Date.now() / 30000)], render);
  ctx.onCleanup(store.on('settings', render));
  store.loadSettings().catch(() => {});
}

// ---------------------------------------------------------------------------
// #/alerts
// ---------------------------------------------------------------------------

function alertCard(a) {
  return h('div', { class: ['alert-card', a.hidden && 'hidden-alert'] },
    h('span', { class: 'alert-icon' }, icon(a.hidden ? 'info' : 'warning', { size: 22 })),
    h('div', { class: 'alert-main' },
      h('div', { class: 'alert-text' }, a.text || 'No description for this code yet.'),
      h('div', { class: 'alert-code' }, h('code', null, a.code || 'Unknown code'),
        a.code ? h('button', { class: 'link-btn alert-copy', type: 'button', onClick: () => copyText(a.code) }, 'Copy') : null)));
}

function mountAlerts(root, ctx) {
  const body = h('div', { class: 'alerts-body' });
  root.append(h('div', { class: 'page page-alerts' }, subHeader(ctx, 'Alerts'), body));
  let open = false;
  liveSubscribe(ctx, (s) => [s?.hms, s?.connection?.status], (s) => {
    const all = s?.hms || [];
    const shown = all.filter((a) => !a.hidden);
    const hidden = all.filter((a) => a.hidden);
    const details = hidden.length
      ? h('details', { class: 'me-details', open, onToggle: (e) => { open = e.currentTarget.open; } },
        h('summary', null, h('span', null, `Hidden by Bambu (${hidden.length})`), icon('chevron-down', { size: 20, cls: 'details-chev' })),
        h('p', { class: 'muted-note' }, 'The phone app hides these codes. They’re usually harmless status messages.'),
        h('div', { class: 'alert-list' }, hidden.map(alertCard)))
      : null;
    clear(body,
      shown.length
        ? h('div', { class: 'alert-list' }, shown.map(alertCard))
        : emptyState({ icon: 'check', title: 'No alerts', text: s?.connection?.status === 'online' ? 'The printer has nothing to report.' : 'Alerts show up here when the printer is online.' }),
      details,
      h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), h('span', null, 'Ask your agent to clear alerts. It explains each code first and asks before it clears anything. Or dismiss them on the printer’s screen.')));
  });
}

// ---------------------------------------------------------------------------
// #/settings
// ---------------------------------------------------------------------------

function segmented(options, value, onChange, label) {
  const el = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': label });
  const render = (v) => clear(el, options.map(([val, text]) => h('button', {
    type: 'button', role: 'radio', 'aria-checked': String(val === v), 'aria-pressed': String(val === v),
    onClick: () => { if (val !== v) { render(val); onChange(val, () => render(v)); } },
  }, text)));
  render(value);
  el.set = render;
  return el;
}

function settingRow(title, sub, control, { stack = false } = {}) {
  return h('div', { class: ['set-row', stack && 'stack'] },
    h('div', { class: 'set-text' }, h('div', { class: 'set-title' }, title), sub ? h('div', { class: 'set-sub' }, sub) : null),
    h('div', { class: 'set-control' }, control));
}

/** The port the dashboard is listening on now (runningPort), not just the saved default. */
function portRow(resp) {
  const saved = resp?.settings?.port;
  const running = isNum(resp?.runningPort) ? resp.runningPort : saved;
  if (!isNum(running)) return null;
  const flag = h('span', { class: 'nowrap' }, '--port');
  const sub = isNum(saved) && saved !== running
    ? [`The saved default is ${saved}. Change it with `, flag, ' when you start the dashboard.']
    : ['Change it with ', flag, ' when you start the dashboard.'];
  return infoRow('Port', String(running), { sub });
}

function mountSettings(root, ctx) {
  const body = h('div', { class: 'settings-body' }, h('div', { class: 'card' }, skeleton({ lines: 4 })));
  root.append(h('div', { class: 'page page-settings' }, subHeader(ctx, 'Settings'), body));

  async function save(patch, rollback) {
    try {
      await store.saveSettings(patch);
    } catch (err) {
      rollback?.();
      toast(err.message, 'error');
    }
  }

  function render(resp) {
    const s = resp?.settings || {};
    const toggle = (key, label) => {
      const t = toggleSwitch({
        checked: !!s[key], label,
        onChange: async (v) => { t.setBusy(true); await save({ [key]: v }, () => t.setChecked(!v)); t.setBusy(false); },
      });
      return t;
    };
    const intervals = [4, 6, 10, 20];
    const fpsList = [5, 10, 15];
    clear(body,
      section('Time-lapse', card(
        settingRow('Auto time-lapse', 'Record every print with the camera and save it on this computer.', toggle('autoTimelapse', 'Auto time-lapse')),
        settingRow('Take a picture', 'Each layer is how the printer’s own time-lapse works and makes the smallest videos. On a timer shows more of a flat print.',
          segmented([['layer', 'Each layer'], ['interval', 'On a timer']], s.timelapseMode === 'interval' ? 'interval' : 'layer', (v, undo) => save({ timelapseMode: v }, undo), 'When to take a picture'), { stack: true }),
        settingRow('Timer gap', 'Only used on a timer. Shorter gaps make smoother, bigger videos.',
          segmented(intervals.map((n) => [n, `${n} s`]), intervals.includes(s.timelapseInterval) ? s.timelapseInterval : 6, (v, undo) => save({ timelapseInterval: v }, undo), 'Picture interval'), { stack: true }))),
      section('Camera', card(
        settingRow('Start live view automatically', 'Play the camera when the Devices page opens.', toggle('autoLive', 'Start live view automatically')),
        settingRow('Live view frame rate', 'Lower uses less of the printer’s bandwidth.',
          segmented(fpsList.map((n) => [n, `${n} fps`]), fpsList.includes(s.cameraFps) ? s.cameraFps : 10, (v, undo) => save({ cameraFps: v }, undo), 'Frame rate'), { stack: true }))),
      section('Appearance', card(
        settingRow('Theme', 'Saved in this browser only.',
          segmented([['system', 'System'], ['dark', 'Dark'], ['light', 'Light']], getTheme(), (v) => setTheme(v), 'Theme'), { stack: true }))),
      section('Dashboard', card(h('div', { class: 'info-list' },
        portRow(resp),
        infoRow('Version', resp?.version || null),
        infoRow('Phone access', resp?.lan ? (resp.lan.enabled ? 'On' : 'Off') : null)))));
  }

  store.loadSettings(true).then(render).catch((err) => {
    if (ctx.signal.aborted) return;
    clear(body, emptyState({ icon: 'warning', title: 'Couldn’t load the settings', text: err.message, action: h('button', { class: 'btn btn-primary', type: 'button', onClick: () => router.navigate('#/settings', { replace: true }) }, 'Try again') }));
  });
}

// ---------------------------------------------------------------------------
// #/phone
// ---------------------------------------------------------------------------

// An iPhone home-screen icon keeps its own sign-in, apart from Safari, so opening the new link in Safari doesn't reach it.
const HOME_SCREEN_NOTE = 'If you added the dashboard to an iPhone home screen, open that icon and paste the new link into its box. If it still asks, remove the icon and add it again from the new link.';

async function signOutOthers() {
  const ok = await confirmSheet({
    title: 'Sign out other devices?',
    body: h('div', null,
      h('p', { class: 'sheet-text' }, 'Phones and browsers that opened the old link will need the new link or QR code to get back in.'),
      h('p', { class: 'sheet-text confirm-extra' }, HOME_SCREEN_NOTE)),
    confirmText: 'Sign them out',
    danger: true,
  });
  if (!ok) return;
  try {
    const r = await postJSON('/api/auth/rotate', {});
    const message = r.message || 'Other devices are signed out. Open the new link or QR code on your phone to sign it in again.';
    toast(/home[- ]screen/i.test(message) ? message : `${message} ${HOME_SCREEN_NOTE}`, 'ok', { timeout: 10000 });
    router.navigate('#/phone', { replace: true });
  } catch (err) {
    toast(err.message, 'error');
  }
}

function mountPhone(root, ctx) {
  const body = h('div', { class: 'phone-body' }, h('div', { class: 'card' }, skeleton({ height: 220 })));
  root.append(h('div', { class: 'page page-phone' }, subHeader(ctx, 'Open on Your Phone'), body));
  store.loadSettings(true).then((resp) => {
    const lan = resp?.lan || {};
    if (!lan.enabled || !lan.urls?.length) {
      clear(body,
        h('div', { class: 'card phone-off' },
          h('div', { class: 'phone-off-icon' }, icon('phone', { size: 34, stroke: 1.5 })),
          h('h2', null, 'Phone access is off'),
          h('p', null, 'Right now only this computer can open the dashboard. Start it with --lan to open it on phones on the same Wi-Fi. A private link and QR code appear here.'),
          codeLine(`${CLI} ui --lan`, { label: 'Copy the command' }),
          h('p', { class: 'card-note' }, 'Stop the dashboard that’s running now first (Ctrl+C in its terminal). To keep it running in the background with phone access, use “Run in background” on the Me page.')));
      return;
    }
    const qr = lan.qrSvg ? h('img', { class: 'qr-img', alt: 'QR code with the private link to this dashboard', src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(lan.qrSvg)}` }) : null;
    clear(body,
      h('div', { class: 'card phone-card' },
        qr ? h('div', { class: 'qr-box' }, qr) : h('div', { class: 'qr-box qr-missing' }, icon('qr', { size: 48 }), h('span', null, 'No QR code available')),
        h('div', { class: 'phone-steps' },
          h('h2', null, 'Scan with your phone’s camera'),
          h('ol', null,
            h('li', null, 'Connect your phone to the same Wi-Fi as this computer.'),
            h('li', null, 'Open the Camera app and point it at the code.'),
            h('li', null, 'Tap the link. Add it to your home screen to use it like an app.')))),
      section('Links', card(h('div', { class: 'code-list' }, lan.urls.map((u) => codeLine(u, { label: 'Copy the link' })))),
        h('p', { class: 'muted-note' }, 'Each link carries a private key. Only share it with people you trust on your network.')),
      section('Signed-in devices', card(
        h('p', { class: 'card-text' }, 'Lost a phone, or shared the link by mistake? Make a new key: every phone and browser signed in with the old link is signed out, and this page shows the new link.'),
        h('button', { class: 'btn btn-danger btn-block', type: 'button', onClick: signOutOthers }, icon('lock', { size: 18 }), 'Sign out other devices')),
        h('p', { class: 'muted-note' }, 'This works from the computer that runs the dashboard.')));
  }).catch((err) => {
    if (ctx.signal.aborted) return;
    clear(body, emptyState({ icon: 'warning', title: 'Couldn’t load the phone links', text: err.message }));
  });
}

// ---------------------------------------------------------------------------
// #/notifications
// ---------------------------------------------------------------------------

function notifySummary(resp) {
  const s = resp?.settings;
  if (!s) return 'Print finished, failed and printer alerts';
  const on = [s.notifyMac !== false && resp?.notify?.mac?.available !== false ? 'this Mac' : null, s.notifyNtfy ? 'your phone (ntfy)' : null, s.notifyWebhook ? 'a webhook' : null].filter(Boolean);
  return on.length ? `To ${on.join(', ')}` : 'Off: turn on alerts for your phone or this Mac';
}

/** A private ntfy topic: "vibe-" and 20 random letters and digits (as hard to guess as a password). */
function randomTopic() {
  const abc = 'abcdefghijkmnopqrstuvwxyz23456789';
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  return `vibe-${Array.from(bytes, (b) => abc[b % abc.length]).join('')}`;
}

function urlField({ value, placeholder, label, onSave, extra }) {
  const input = h('input', { class: 'text-input', type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', placeholder, value: value || '', 'aria-label': label });
  const saveBtn = h('button', { class: 'btn btn-sm', type: 'button', onClick: async () => { saveBtn.disabled = true; await onSave(input.value.trim()); saveBtn.disabled = false; } }, 'Save');
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveBtn.click(); });
  return { el: h('div', { class: 'url-field' }, input, h('div', { class: 'url-field-actions' }, extra || null, saveBtn)), input };
}

function mountNotifications(root, ctx) {
  const body = h('div', { class: 'settings-body' }, h('div', { class: 'card' }, skeleton({ lines: 4 })));
  root.append(h('div', { class: 'page page-settings page-notify' }, subHeader(ctx, 'Notifications'), body));

  async function save(patch, rollback) {
    try {
      await store.saveSettings(patch);
      return true;
    } catch (err) {
      rollback?.();
      toast(err.message, 'error');
      return false;
    }
  }

  function render(resp) {
    const s = resp?.settings || {};
    const macAvailable = resp?.notify?.mac?.available !== false;
    const macToggle = toggleSwitch({
      checked: macAvailable && s.notifyMac !== false, label: 'Notifications on this Mac', disabled: !macAvailable,
      onChange: async (v) => { macToggle.setBusy(true); await save({ notifyMac: v }, () => macToggle.setChecked(!v)); macToggle.setBusy(false); },
    });

    const topicNote = h('div', { class: 'ntfy-topic' });
    const ntfy = urlField({
      value: s.notifyNtfy, placeholder: 'https://ntfy.sh/your-private-topic', label: 'ntfy topic address',
      onSave: async (v) => { if (await save({ notifyNtfy: v })) { toast(v ? 'Phone alerts are on. Send a test to check.' : 'Phone alerts are off.', 'ok'); showTopic(v); } },
      extra: h('button', { class: 'btn btn-sm', type: 'button', onClick: () => { ntfy.input.value = `https://ntfy.sh/${randomTopic()}`; ntfy.input.focus(); toast('A private topic is filled in. Press Save.', 'info'); } }, 'Make a private topic'),
    });
    function showTopic(url) {
      const topic = (url || '').split('/').filter(Boolean).pop();
      clear(topicNote, url && topic ? [h('div', { class: 'set-sub' }, 'In the ntfy app, tap + and subscribe to this topic:'), codeLine(topic, { label: 'Copy the topic' })] : null);
    }
    showTopic(s.notifyNtfy);

    const hook = urlField({
      value: s.notifyWebhook, placeholder: 'https://…', label: 'Webhook address',
      onSave: async (v) => { if (await save({ notifyWebhook: v })) toast(v ? 'The webhook is saved.' : 'The webhook is off.', 'ok'); },
    });

    const supported = browserNotifySupported();
    const browserToggle = toggleSwitch({
      checked: browserNotifyOn(), label: 'Notifications in this browser', disabled: !supported,
      onChange: async (v) => {
        const now = await setBrowserNotify(v);
        browserToggle.setChecked(now);
        if (v && !now) toast('The browser didn’t allow notifications. Allow them in its site settings.', 'warn');
      },
    });

    const testBtn = h('button', {
      class: 'btn btn-primary btn-block', type: 'button',
      onClick: async () => {
        testBtn.disabled = true;
        try {
          const r = await postJSON('/api/notify/test', {});
          toast(r.message || 'Sent.', 'ok');
        } catch (err) {
          toast(err.message, 'warn', { timeout: 9000 });
        }
        testBtn.disabled = false;
      },
    }, icon('bell', { size: 18 }), 'Send a test notification');

    clear(body,
      h('p', { class: 'page-intro' }, 'In LAN Only mode, Bambu Handy can’t send alerts. The dashboard sends its own when a print finishes, fails, stops or pauses, and when the printer shows a new alert.'),
      section('This Mac', card(
        settingRow('Show notifications', macAvailable ? 'In Notification Center, while the dashboard runs on this computer.' : 'Only available when the dashboard runs on a Mac.', macToggle))),
      section('Your phone', card(
        h('div', { class: 'set-row stack' },
          h('div', { class: 'set-text' },
            h('div', { class: 'set-title' }, 'Alerts with the ntfy app'),
            h('div', { class: 'set-sub' }, 'Install the free ntfy app (iPhone or Android). Make a private topic here, save it, then subscribe to the same topic in the app. Alerts arrive anywhere, even away from home.')),
          h('div', { class: 'set-control' }, ntfy.el, topicNote))),
        h('p', { class: 'muted-note' }, 'The topic name works like a password: keep it private. Alerts pass through ntfy.sh (or your own ntfy server) and carry only the print name and result.')),
      section('Webhook', card(
        h('div', { class: 'set-row stack' },
          h('div', { class: 'set-text' },
            h('div', { class: 'set-title' }, 'Send alerts to a web address'),
            h('div', { class: 'set-sub' }, 'For Home Assistant, Discord, Slack, n8n and similar. The dashboard POSTs JSON with title, message, text and content.')),
          h('div', { class: 'set-control' }, hook.el)))),
      section('This browser', card(
        settingRow('System notifications', supported ? 'While this page is open, even in a background tab. The page keeps its live connection to the dashboard open for this. Once the tab is closed, alerts only reach this Mac or ntfy.' : 'Browsers only allow this on this computer or over https. Use ntfy for phone alerts.', browserToggle))),
      testBtn);
  }

  store.loadSettings(true).then(render).catch((err) => {
    if (ctx.signal.aborted) return;
    clear(body, emptyState({ icon: 'warning', title: 'Couldn’t load the settings', text: err.message }));
  });
}

// ---------------------------------------------------------------------------
// #/away
// ---------------------------------------------------------------------------

function mountAway(root, ctx) {
  const body = h('div', { class: 'phone-body' }, h('div', { class: 'card' }, skeleton({ height: 160 })));
  root.append(h('div', { class: 'page page-away' }, subHeader(ctx, 'Away From Home'), body));
  store.loadSettings(true).then((resp) => {
    const away = resp?.away || {};
    const ts = away.tailscale || {};
    const lanOn = !!resp?.lan?.enabled;
    const statusText = !ts.installed
      ? 'Tailscale isn’t installed on this computer yet.'
      : !ts.running
        ? 'Tailscale is installed here but not connected. Open Tailscale and sign in.'
        : !lanOn
          ? 'Tailscale is connected. Start the dashboard with phone access (--lan) to get your links.'
          : 'Tailscale is connected. Open one of the links below on your phone.';
    clear(body,
      h('p', { class: 'page-intro' }, 'LAN Only keeps your printer off the internet, so the dashboard lives on your home network. To check on a print from anywhere without switching to cloud mode, connect your phone to this computer with Tailscale: a free, private network between your own devices.'),
      section('Status', card(h('div', { class: 'info-list' },
        infoRow('Tailscale on this computer', ts.installed ? (ts.running ? 'Connected' : 'Not connected') : 'Not installed', { icon: 'wifi' }),
        infoRow('Phone access', lanOn ? 'On' : 'Off', { icon: 'phone' }))),
        h('p', { class: 'muted-note' }, statusText)),
      away.urls?.length
        ? section('Your links', card(h('div', { class: 'code-list' }, away.urls.map((u) => codeLine(u, { label: 'Copy the link' })))),
          h('p', { class: 'muted-note' }, 'These work only on your own devices signed in to Tailscale. Each link carries the dashboard’s private key.'))
        : null,
      section('Set it up once', card(h('ol', { class: 'steps' },
        h('li', null, 'Install Tailscale on this computer and on your phone (tailscale.com/download), and sign in to the same account on both.'),
        h('li', null, 'Run the dashboard with phone access, or turn on “Run in background” on the Me page:', h('div', { class: 'steps-code' }, codeLine(`${CLI} ui --lan`, { label: 'Copy the command' }))),
        h('li', null, 'Come back to this page and open your link on the phone with Tailscale on. Add it to the home screen to use it like an app.')))),
      section('Only need alerts?', card(h('p', { class: 'card-text' }, 'Phone alerts through the ntfy app work anywhere without Tailscale. ',
        h('a', { href: '#/notifications' }, 'Set up notifications'), '.'))));
  }).catch((err) => {
    if (ctx.signal.aborted) return;
    clear(body, emptyState({ icon: 'warning', title: 'Couldn’t load this page', text: err.message }));
  });
}

// ---------------------------------------------------------------------------
// #/cloud
// ---------------------------------------------------------------------------

function mountCloud(root, ctx) {
  const p = store.state?.printer || {};
  const yes = (title, sub) => h('li', { class: 'cloud-item ok' }, icon('check', { size: 18 }), h('span', null, h('b', null, title), sub ? h('small', null, sub) : null));
  const when = (title, sub) => h('li', { class: 'cloud-item' }, icon('info', { size: 18 }), h('span', null, h('b', null, title), sub ? h('small', null, sub) : null));
  root.append(h('div', { class: 'page page-cloud' },
    subHeader(ctx, 'LAN Only and Cloud'),
    h('p', { class: 'page-intro' }, 'Keep the printer in LAN Only + Developer Mode. Your agents can print, and this dashboard covers what Bambu Handy did. Switch to cloud mode only for the few things below.'),
    section('Works in LAN Only mode', card(h('ul', { class: 'cloud-list' },
      yes('Live camera, progress, temperatures, filament and alerts', 'Devices page, on this computer or your phone'),
      yes('Pause, resume, stop, light and speed', 'The buttons on the Devices and Device Control pages'),
      yes('Start prints', 'Your designs, uploaded .3mf or .stl files (MakerWorld downloads), and files already on the printer'),
      yes('Time-lapses', 'The printer’s own, plus one recorded for every print on this computer'),
      yes('Printing history', 'Kept on this computer'),
      yes('Notifications', 'This Mac, the ntfy app on your phone, or a webhook'),
      yes('Away from home', 'With Tailscale (Me › Away from home)'),
      yes('Agents', 'Design, slice, queue and print by talking to your AI agent')))),
    section('When to switch to cloud', card(h('ul', { class: 'cloud-list' },
      when('Firmware updates', `${p.updateAvailable ? `Version ${p.updateAvailable} is available. ` : ''}You can stay in LAN Only: download the firmware for your printer from Bambu Lab’s website, copy it to a USB drive and update from the printer’s screen. Or switch to cloud, update, and switch back.`),
      when('One-tap printing from MakerWorld or Bambu Handy', 'Instead, download the model’s .3mf from MakerWorld and upload it here (Models › Upload).'),
      when('Cloud-only features', 'Sharing to MakerWorld, cloud print history, and Bambu Handy itself.')))),
    section('Switching back to LAN Only', card(h('ol', { class: 'steps' },
      h('li', null, 'On the printer’s screen, open Settings and turn on LAN Only (on X1, P1, A1 and P2S: Settings › Network).'),
      h('li', null, 'Turn on Developer Mode. On the X2D and H2 series, tap “LAN Only” to open its page; the Developer Mode switch is inside.'),
      h('li', null, 'Check that LAN Only Liveview is on, so the camera keeps working.')))),
    h('p', { class: 'muted-note' }, 'The access code stays the same when you switch, so nothing here needs to change.')));
}

// ---------------------------------------------------------------------------
// #/about
// ---------------------------------------------------------------------------

function mountAbout(root, ctx) {
  const version = h('span', null, store.settings?.version || store.state?.version || '');
  root.append(h('div', { class: 'page page-about' },
    subHeader(ctx, 'About'),
    h('div', { class: 'card about-hero' },
      logoImg(72),
      h('h2', { class: 'about-name' }, 'Vibe Engineering'),
      h('div', { class: 'about-version' }, 'Version ', version),
      h('p', { class: 'about-text' }, 'A local dashboard for your 3D printer: live camera, current print, queue, filament and time-lapses. It runs on this computer and talks to the printer on your own network.')),
    section('Made with', card(h('div', { class: 'info-list' },
      infoRow('Printer control', 'bambu-printer-mcp', { icon: 'printer' }),
      infoRow('Design', 'SolidCraft', { icon: 'cube' }),
      infoRow('Slicing', 'Bambu Studio', { icon: 'layers' }),
      infoRow('Video', 'ffmpeg', { icon: 'video' })))),
    h('p', { class: 'about-legal' }, 'Not affiliated with, endorsed by or sponsored by Bambu Lab. Bambu Lab and the printer names are trademarks of their owners. All icons and drawings here are original.')));
  store.loadSettings().then((s) => { if (s?.version) version.textContent = s.version; }).catch(() => {});
}

// ---------------------------------------------------------------------------

const PAGES = {
  me: mountMe,
  history: mountHistory,
  queue: mountQueue,
  filament: mountFilament,
  device: mountDevice,
  alerts: mountAlerts,
  settings: mountSettings,
  notifications: mountNotifications,
  phone: mountPhone,
  away: mountAway,
  cloud: mountCloud,
  about: mountAbout,
};

export function mount(root, ctx) {
  const fn = PAGES[ctx.route] || mountMe;
  return fn(root, ctx);
}
