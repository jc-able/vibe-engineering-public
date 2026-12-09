/**
 * Files (#/files?tab=timelapse|model&source=local|printer|internal&date=all|today|7d|30d):
 * Timelapse | Model tabs, a date filter, a storage picker and a grid of cards.
 * Time-lapses play in the in-page player; model files open the print dialog.
 * Edit mode selects time-lapses on this computer and moves them to the Trash (or, where Finder
 * can't be used, to the workspace .trash folder; the server says which).
 *
 *   mount(root, ctx)          the view
 *   openMenu(anchor, {options, value, onSelect, label}) -> {close}   small dropdown menu (popover)
 */
import {
  h, clear, icon, fmt, router, getJSON, postJSON, toast, confirmSheet, pageHeader, emptyState,
  thumbImg, spinner, skeleton,
} from '../app.js';
import { openVideoPlayer } from '../components/video-player.js';
import { openPrintDialog } from '../components/print-dialog.js';
import { pickAndUpload } from '../components/upload.js';

const TABS = [
  { id: 'timelapse', label: 'Timelapse' },
  { id: 'model', label: 'Model' },
];
const DATES = [
  { value: 'all', label: 'All dates', short: 'Date filter' },
  { value: 'today', label: 'Today', short: 'Today' },
  { value: '7d', label: 'Last 7 days', short: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days', short: 'Last 30 days' },
];
const FALLBACK_SOURCES = [{ id: 'local', label: 'This computer', available: true }];

/** One toast for the deletes, from the server's messages ("Moved "x" to the Trash."), which say where they went. */
export function movedSummary(messages) {
  if (messages.length === 1) return messages[0] || 'Deleted the time-lapse.';
  const groups = new Map();
  for (const m of messages) {
    const dest = (String(m).match(/^Moved ".*" to (the [\s\S]+)$/) || [])[1] || '';
    groups.set(dest, (groups.get(dest) || 0) + 1);
  }
  return [...groups].map(([dest, n]) => `Moved ${n} time-lapse${n === 1 ? '' : 's'}${dest ? ` to ${dest}` : '.'}`).join(' ');
}

function inDateRange(iso, range) {
  if (range === 'all') return true;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  if (range === 'today') return d.toDateString() === now.toDateString();
  const days = range === '7d' ? 7 : 30;
  return now.getTime() - d.getTime() <= days * 86400000;
}

// ---------------------------------------------------------------------------
// Dropdown menu
// ---------------------------------------------------------------------------

let openMenuRef = null;

export function openMenu(anchor, { options = [], value, onSelect, label = 'Options' } = {}) {
  openMenuRef?.close();
  const prevFocus = document.activeElement;
  const items = options.map((o) => h('button', {
    class: ['menu-item', o.value === value && 'selected'],
    type: 'button',
    role: 'menuitemradio',
    'aria-checked': String(o.value === value),
    disabled: o.disabled,
    onClick: () => { close(); onSelect?.(o.value); },
  },
  h('span', { class: 'menu-item-main' },
    h('span', { class: 'menu-item-label' }, o.label),
    o.sub ? h('span', { class: 'menu-item-sub' }, o.sub) : null),
  o.value === value ? icon('check', { size: 18, cls: 'menu-check' }) : null));
  const menu = h('div', { class: 'menu', role: 'menu', 'aria-label': label }, items);
  const layer = h('div', { class: 'menu-layer', onClick: (e) => { if (e.target === layer) close(); } }, menu);
  document.body.append(layer);
  anchor.setAttribute('aria-expanded', 'true');

  // Place it under the anchor, kept inside the window.
  const r = anchor.getBoundingClientRect();
  const width = Math.max(r.width, Math.min(300, window.innerWidth - 24));
  menu.style.minWidth = `${Math.round(Math.min(width, window.innerWidth - 24))}px`;
  const mw = menu.offsetWidth;
  const left = Math.max(12, Math.min(r.left, window.innerWidth - mw - 12));
  menu.style.left = `${Math.round(left)}px`;
  const below = r.bottom + 6;
  const mh = menu.offsetHeight;
  menu.style.top = `${Math.round(below + mh > window.innerHeight - 12 ? Math.max(12, r.top - mh - 6) : below)}px`;

  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const live = items.filter((b) => !b.disabled);
      const i = live.indexOf(document.activeElement);
      const next = live[(i + (e.key === 'ArrowDown' ? 1 : -1) + live.length) % live.length];
      next?.focus();
    }
  };
  const onScroll = () => close();
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onScroll);
  window.addEventListener('scroll', onScroll, { passive: true });
  setTimeout(() => (items.find((b) => b.classList.contains('selected') && !b.disabled) || items.find((b) => !b.disabled))?.focus({ preventScroll: true }), 0);

  function close() {
    if (!layer.isConnected) return;
    layer.remove();
    anchor.setAttribute('aria-expanded', 'false');
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onScroll);
    window.removeEventListener('scroll', onScroll);
    if (openMenuRef?.layer === layer) openMenuRef = null;
    // Give focus back to the button that opened the menu (Safari doesn't focus buttons on click).
    const back = document.contains(anchor) ? anchor : prevFocus;
    if (back && document.contains(back)) { try { back.focus({ preventScroll: true }); } catch { /* ignore */ } }
  }
  openMenuRef = { close, layer };
  return { close };
}

function selectButton(text, onClick, { active = false, label } = {}) {
  return h('button', { class: ['select-btn', 'files-select', active && 'active'], type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': label, onClick },
    h('span', { class: 'select-btn-text' }, text),
    icon('caret', { size: 16, cls: 'select-caret' }));
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

function selectMark(selected) {
  return h('span', { class: ['sel-mark', selected && 'on'], 'aria-hidden': 'true' }, selected ? icon('check', { size: 16, stroke: 2.8 }) : null);
}

function timelapseCard(item, { editing, selected, onOpen, onToggle }) {
  const selectable = editing && item.deletable;
  const thumb = thumbImg(item.thumbUrl, { cls: 'tl-thumb', icon: 'timelapse', alt: '' });
  if (Number.isFinite(item.durationSec)) thumb.append(h('span', { class: 'tl-badge' }, icon('clock', { size: 15, stroke: 2 }), fmt.duration(item.durationSec)));
  if (!editing && item.mediaUrl) thumb.append(h('span', { class: 'tl-play', 'aria-hidden': 'true' }, icon('play', { size: 22 })));
  if (selectable) thumb.append(selectMark(selected));
  return h('button', {
    class: ['file-card', 'tl-card', editing && !item.deletable && 'not-selectable', selected && 'selected'],
    type: 'button',
    disabled: editing && !item.deletable,
    'aria-pressed': editing ? String(!!selected) : null,
    'aria-label': `${item.name}${Number.isFinite(item.durationSec) ? `, ${fmt.duration(item.durationSec)}` : ''}${Number.isFinite(item.size) ? `, ${fmt.bytes(item.size)}` : ''}`,
    title: editing && !item.deletable ? 'Only time-lapses on this computer can be deleted here.' : item.name,
    onClick: () => (editing ? onToggle(item) : onOpen(item)),
  },
  thumb,
  h('span', { class: 'file-info' },
    h('span', { class: 'file-name' }, item.name),
    h('span', { class: 'file-sub' }, [Number.isFinite(item.size) ? fmt.bytes(item.size) : null].filter(Boolean).join(' · ') || fmt.date(item.mtime))));
}

function modelCard(item, { editing, selected, onPrint, onToggle }) {
  const selectable = editing && item.deletable;
  const thumb = thumbImg(item.thumbUrl, { cls: 'mc-thumb', icon: 'cube', alt: '' });
  if (selectable) thumb.append(selectMark(selected));
  const plates = item.plateCount ?? item.plates?.length ?? 0;
  const main = h('button', {
    class: 'mc-main',
    type: 'button',
    disabled: editing ? !item.deletable : !item.printable,
    'aria-label': editing ? `Select ${item.name}` : `Print ${item.name}`,
    onClick: () => (editing ? onToggle(item) : onPrint(item)),
  },
  thumb,
  plates > 1 ? h('span', { class: 'mc-plates' }, `${plates} plates`) : null,
  h('span', { class: 'file-info' },
    h('span', { class: 'file-name mc-name' }, item.name),
    h('span', { class: 'mc-meta' },
      h('span', { class: 'mc-stat' }, icon('clock', { size: 17 }), Number.isFinite(item.printTimeSec) ? fmt.hours(item.printTimeSec) : '—'),
      h('span', { class: 'mc-stat' }, icon('spool', { size: 17 }), Number.isFinite(item.weightG) ? fmt.grams(item.weightG) : '—'))));
  return h('div', { class: ['file-card', 'model-card', editing && !item.deletable && 'not-selectable', selected && 'selected', !item.printable && 'unprintable'] },
    main,
    h('button', {
      class: 'mc-start',
      type: 'button',
      disabled: editing || !item.printable,
      title: item.printable ? (item.source === 'local' ? `Print ${item.name}` : `Print ${item.name} again (it is copied to this computer first)`) : 'This file isn’t sliced for printing yet.',
      onClick: () => onPrint(item),
    }, item.printable ? (item.source === 'local' ? 'Start Print' : 'Print again') : 'Not sliced'));
}

function skeletonGrid(tab) {
  const n = tab === 'model' ? 4 : 6;
  return h('div', { class: ['files-grid', tab === 'model' ? 'grid-models' : 'grid-tl'], 'aria-busy': 'true', 'aria-label': 'Loading files' },
    Array.from({ length: n }, () => h('div', { class: ['file-card', 'skel-card'] },
      h('div', { class: ['skel', tab === 'model' ? 'skel-sq' : 'skel-sq'] }),
      h('div', { class: 'file-info' }, skeleton({ lines: 2 })))));
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function mount(root, ctx) {
  const st = {
    tab: ctx.params.tab === 'model' ? 'model' : 'timelapse',
    source: ['local', 'printer', 'internal'].includes(ctx.params.source) ? ctx.params.source : 'local',
    date: DATES.some((d) => d.value === ctx.params.date) ? ctx.params.date : 'all',
    sources: null,
    result: null, // last /api/files answer
    loading: true,
    error: '',
    editing: false,
    selected: new Set(),
    deleting: false,
  };
  let loadAbort = null;

  const showBack = ['devices', 'control', 'me', 'history'].includes(ctx.prev);
  const tabsEl = h('div', { class: 'tabs files-tabs', role: 'tablist', 'aria-label': 'File type' });
  const header = pageHeader({ titleEl: tabsEl, back: showBack ? '#/devices' : false, center: true });
  header.classList.add('files-header');
  const filters = h('div', { class: 'files-filters' });
  const top = h('div', { class: 'files-top' }, header, filters);
  const body = h('div', { class: 'files-body' });
  const selectBar = h('div', { class: 'select-bar', hidden: true });
  root.append(h('div', { class: 'page page-files' }, top, body, selectBar));

  // --- header + filters ------------------------------------------------------

  function renderTabs() {
    clear(tabsEl, TABS.map((t) => h('button', {
      class: ['tab', st.tab === t.id && 'active'],
      type: 'button',
      role: 'tab',
      'aria-selected': String(st.tab === t.id),
      onClick: () => {
        if (st.tab === t.id) return;
        st.tab = t.id;
        st.editing = false;
        st.selected.clear();
        router.updateParams({ tab: t.id });
        renderTabs();
        load();
      },
    }, t.label)));
  }

  function sourceList() {
    return st.sources?.length ? st.sources : FALLBACK_SOURCES;
  }

  function renderFilters() {
    const src = sourceList().find((s) => s.id === st.source) || { label: st.source === 'internal' ? 'Printer storage' : st.source === 'printer' ? 'Printer USB/SD' : 'This computer' };
    const date = DATES.find((d) => d.value === st.date) || DATES[0];
    const items = st.result?.items || [];
    const canEdit = items.some((i) => i.deletable);
    const dateBtn = st.tab === 'timelapse'
      ? selectButton(date.short, (e) => openMenu(e.currentTarget, {
        label: 'Date filter',
        value: st.date,
        options: DATES.map((d) => ({ value: d.value, label: d.label })),
        onSelect: (v) => { st.date = v; router.updateParams({ date: v === 'all' ? null : v }); renderFilters(); renderBody(); },
      }), { active: st.date !== 'all', label: `Date filter: ${date.label}` })
      : null;
    const srcBtn = selectButton(src.label, (e) => {
      const open = (list) => openMenu(e.currentTarget, {
        label: 'Storage',
        value: st.source,
        options: list.map((s) => ({
          value: s.id,
          label: s.label,
          disabled: s.available === false && s.id !== st.source,
          sub: s.available === false ? s.reason || 'Not available right now.' : s.checking ? 'Checking…' : null,
        })),
        onSelect: (v) => {
          if (v === st.source) return;
          st.source = v;
          st.editing = false;
          st.selected.clear();
          router.updateParams({ source: v === 'local' ? null : v });
          load();
        },
      });
      open(sourceList());
      loadSources(); // refresh the availability in the background for next time
    }, { label: `Storage: ${src.label}` });
    const editBtn = h('button', {
      class: ['files-edit', st.editing && 'active'],
      type: 'button',
      disabled: !st.editing && (!canEdit || st.loading),
      title: canEdit ? (st.editing ? 'Leave select mode' : 'Select time-lapses to delete') : st.tab === 'model' ? 'Model files can’t be deleted here.' : 'Only time-lapses on this computer can be deleted here.',
      onClick: () => {
        st.editing = !st.editing;
        st.selected.clear();
        renderFilters();
        renderBody();
      },
    }, st.editing ? 'Done' : 'Edit');
    const uploadBtn = st.tab === 'model' && !st.editing
      ? h('button', { class: 'files-edit files-upload', type: 'button', title: 'Upload a .3mf or .stl (for example a MakerWorld download)', onClick: () => pickAndUpload() }, icon('upload', { size: 18 }), h('span', null, 'Upload'))
      : null;
    clear(filters, h('div', { class: 'files-filter-group' }, dateBtn, srcBtn), h('div', { class: 'files-filter-actions' }, uploadBtn, editBtn));
  }

  // --- body ------------------------------------------------------------------

  function emptyFor() {
    const src = sourceList().find((s) => s.id === st.source);
    if (st.tab === 'timelapse') {
      if (st.source === 'local') {
        return emptyState({
          icon: 'timelapse',
          title: 'No time-lapses yet',
          text: 'Time-lapses you record appear here. Turn on Auto time-lapse in Settings and the next print is recorded for you.',
          action: h('a', { class: 'btn btn-primary', href: '#/settings' }, icon('settings', { size: 18 }), 'Open Settings'),
        });
      }
      return emptyState({ icon: 'timelapse', title: 'No time-lapses here', text: `Time-lapses the printer records show up in ${src?.label || 'this storage'}. Turn on “Record time-lapse on the printer” when you start a print.` });
    }
    if (st.source === 'local') {
      return emptyState({
        icon: 'cube',
        title: 'No sliced files yet',
        text: 'Sliced files (.gcode.3mf) in your workspace appear here. Ask your agent to slice a model, then print it from here.',
        action: h('a', { class: 'btn', href: '#/models' }, icon('cube', { size: 18 }), 'See your models'),
      });
    }
    return emptyState({ icon: 'cube', title: 'No print files here', text: `Print files (.3mf and .gcode) on ${src?.label || 'this storage'} appear here.` });
  }

  function renderSelectBar(items) {
    if (!st.editing) { selectBar.hidden = true; clear(selectBar); return; }
    const deletable = items.filter((i) => i.deletable);
    const n = st.selected.size;
    const all = deletable.length > 0 && deletable.every((i) => st.selected.has(i.id));
    selectBar.hidden = false;
    clear(selectBar,
      h('button', {
        class: 'btn btn-ghost btn-sm', type: 'button', disabled: !deletable.length || st.deleting,
        onClick: () => { if (all) st.selected.clear(); else deletable.forEach((i) => st.selected.add(i.id)); renderBody(); },
      }, all ? 'Select none' : 'Select all'),
      h('span', { class: 'select-count' }, n ? `${n} selected` : 'Tap time-lapses to select'),
      h('button', { class: 'btn btn-danger btn-sm', type: 'button', disabled: !n || st.deleting, onClick: deleteSelected },
        st.deleting ? spinner(16) : icon('trash', { size: 18 }), h('span', null, 'Delete')));
  }

  async function deleteSelected() {
    const ids = [...st.selected];
    if (!ids.length) return;
    const items = (st.result?.items || []).filter((i) => ids.includes(i.id));
    const one = items.length === 1;
    // The server says where deletes go: the computer's Trash, or the hidden .trash folder in the
    // workspace (Linux, or when Finder can't be used).
    const where = st.result?.deleteTo === 'workspace' ? 'the hidden .trash folder in your workspace' : 'the Trash on this computer';
    const ok = await confirmSheet({
      title: one ? 'Delete this time-lapse?' : `Delete ${items.length} time-lapses?`,
      body: one
        ? `“${items[0].name}” moves to ${where}, so you can still get it back.`
        : `They move to ${where}, so you can still get them back.`,
      confirmText: 'Delete',
      danger: true,
    });
    if (!ok) return;
    st.deleting = true;
    renderBody();
    const moved = []; // the server's messages, which name where each one went
    const errors = [];
    for (const item of items) {
      try {
        const res = await postJSON('/api/files/delete', { id: item.id }, { signal: ctx.signal });
        moved.push(String(res?.message || ''));
      } catch (err) {
        if (err.name === 'AbortError') return;
        errors.push(err.message);
      }
    }
    st.deleting = false;
    if (moved.length) toast(movedSummary(moved), 'ok');
    if (errors.length) toast(errors[0], 'error');
    st.editing = false;
    st.selected.clear();
    load();
  }

  function renderBody() {
    if (st.loading && !st.result) { clear(body, skeletonGrid(st.tab)); renderSelectBar([]); return; }
    if (st.error) {
      clear(body, emptyState({ icon: 'warning', title: 'Couldn’t load the files', text: st.error, action: h('button', { class: 'btn btn-primary', type: 'button', onClick: load }, icon('refresh', { size: 18 }), 'Try again') }));
      renderSelectBar([]);
      return;
    }
    const res = st.result || { items: [] };
    if (res.available === false) {
      const src = sourceList().find((s) => s.id === st.source);
      clear(body, emptyState({
        icon: st.source === 'local' ? 'files' : 'printer',
        title: `${src?.label || 'This storage'} isn’t available`,
        text: res.error || src?.reason || 'It can’t be read right now.',
        action: st.source !== 'local' ? h('button', { class: 'btn', type: 'button', onClick: () => { st.source = 'local'; router.updateParams({ source: null }); load(); } }, 'Show files on this computer') : null,
      }));
      renderSelectBar([]);
      return;
    }
    const all = res.items || [];
    const items = st.tab === 'timelapse' ? all.filter((i) => inDateRange(i.mtime, st.date)) : all;
    if (!all.length) { clear(body, res.error ? h('p', { class: 'files-note' }, icon('warning', { size: 16 }), res.error) : null, emptyFor()); renderSelectBar([]); return; }
    if (!items.length) {
      const date = DATES.find((d) => d.value === st.date);
      clear(body, emptyState({
        icon: 'calendar',
        title: `Nothing from ${date.label.toLowerCase()}`,
        text: `There are ${all.length} time-lapse${all.length === 1 ? '' : 's'} from other dates.`,
        action: h('button', { class: 'btn', type: 'button', onClick: () => { st.date = 'all'; router.updateParams({ date: null }); renderFilters(); renderBody(); } }, 'Show all dates'),
      }));
      renderSelectBar([]);
      return;
    }
    const opts = {
      editing: st.editing,
      onOpen: (item) => openVideoPlayer(item),
      onPrint: (item) => openPrintDialog({ fileId: item.id }, { item }),
      onToggle: (item) => {
        if (!item.deletable) return;
        if (st.selected.has(item.id)) st.selected.delete(item.id); else st.selected.add(item.id);
        renderBody();
      },
    };
    const grid = h('div', { class: ['files-grid', st.tab === 'model' ? 'grid-models' : 'grid-tl', st.editing && 'editing'] },
      items.map((item) => (st.tab === 'model'
        ? modelCard(item, { ...opts, selected: st.selected.has(item.id) })
        : timelapseCard(item, { ...opts, selected: st.selected.has(item.id) }))));
    clear(body,
      res.error ? h('p', { class: 'files-note' }, icon('warning', { size: 16 }), res.error) : null,
      grid,
      h('p', { class: 'files-count' }, `${items.length} ${st.tab === 'model' ? (items.length === 1 ? 'file' : 'files') : items.length === 1 ? 'time-lapse' : 'time-lapses'}`));
    renderSelectBar(items);
  }

  // --- data ------------------------------------------------------------------

  async function loadSources() {
    try {
      const list = await getJSON('/api/files/sources', { signal: ctx.signal });
      if (Array.isArray(list) && list.length) {
        st.sources = list;
        renderFilters();
      }
    } catch { /* keep the fallback list */ }
  }

  // Print times for a large printer library arrive in the background (the answer says pending):
  // ask again every few seconds, without the loading skeleton, until they are all in.
  let pendingTimer = null;
  function schedulePendingRefresh() {
    clearTimeout(pendingTimer);
    pendingTimer = st.result?.pending && !ctx.signal.aborted ? setTimeout(refreshQuietly, 4000) : null;
  }

  async function refreshQuietly() {
    pendingTimer = null;
    if (ctx.signal.aborted || st.loading) return;
    if (st.editing || st.deleting) { schedulePendingRefresh(); return; }
    const want = { tab: st.tab, source: st.source };
    let res;
    try {
      res = await getJSON(`/api/files?kind=${want.tab}&source=${encodeURIComponent(want.source)}`, { signal: ctx.signal });
    } catch {
      return; // the next full load tries again
    }
    if (ctx.signal.aborted || st.loading || st.tab !== want.tab || st.source !== want.source || !res || !Array.isArray(res.items)) return;
    if (st.editing || st.deleting) { schedulePendingRefresh(); return; }
    st.result = res;
    renderBody();
    schedulePendingRefresh();
  }

  async function load() {
    clearTimeout(pendingTimer);
    pendingTimer = null;
    loadAbort?.abort();
    const ac = new AbortController();
    loadAbort = ac;
    const onAbort = () => ac.abort();
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    st.loading = true;
    st.error = '';
    st.result = null;
    renderFilters();
    renderBody();
    try {
      const res = await getJSON(`/api/files?kind=${st.tab}&source=${encodeURIComponent(st.source)}`, { signal: ac.signal });
      if (loadAbort !== ac) return;
      st.result = res && Array.isArray(res.items) ? res : { available: true, items: Array.isArray(res) ? res : [] };
    } catch (err) {
      if (err.name === 'AbortError') return;
      st.error = err.message;
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
    }
    if (loadAbort !== ac) return;
    st.loading = false;
    renderFilters();
    renderBody();
    schedulePendingRefresh();
  }

  // A finished recording becomes a new local time-lapse a few seconds later.
  const offRecorder = ctx.store.on('recorder', (r) => {
    if (r && r.active === false && st.tab === 'timelapse' && st.source === 'local' && !st.editing) setTimeout(() => { if (!ctx.signal.aborted) load(); }, 5000);
  });

  // An upload or a slice adds a model file on this computer: show it.
  const onFilesChanged = () => {
    if (ctx.signal.aborted || st.tab !== 'model') return;
    if (st.source !== 'local') { st.source = 'local'; router.updateParams({ source: null }); }
    load();
  };
  window.addEventListener('vibe:files-changed', onFilesChanged);

  renderTabs();
  renderFilters();
  loadSources();
  load();

  return () => {
    offRecorder();
    clearTimeout(pendingTimer);
    window.removeEventListener('vibe:files-changed', onFilesChanged);
    loadAbort?.abort();
    openMenuRef?.close();
  };
}
