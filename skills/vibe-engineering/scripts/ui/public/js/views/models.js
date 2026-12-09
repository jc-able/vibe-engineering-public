/**
 * Models (#/models): the person's own designs from <workspace>/models, in place of the
 * phone app's online model browser. A search field, a grid of cards (render, name,
 * updated date, STL / 3MF / Sliced chips) and a details sheet with the renders, files,
 * slice info, Start Print and Add to queue.
 */
import {
  h, clear, icon, fmt, router, getJSON, postJSON, toast, openSheet, actionSheet, pageHeader, emptyState,
  thumbImg, chip, skeleton, spinner,
} from '../app.js';
import { openPrintDialog } from '../components/print-dialog.js';
import { pickAndUpload, sliceModel } from '../components/upload.js';

/** The file a model can be sliced from (its project 3MF, else its STL), as a file id. */
function sliceSource(model) {
  const f = model.files || {};
  for (const k of ['threemf', 'stl']) if (f[k] && typeof f[k] === 'object' && f[k].id) return f[k].id;
  return null;
}

/** A magnifier for the search field (icons.js has no search glyph). */
function searchIcon() {
  return h('svg', { class: 'icon search-icon', width: '18', height: '18', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'aria-hidden': 'true', focusable: 'false' },
    h('circle', { cx: '11', cy: '11', r: '6.5' }), h('path', { d: 'M16 16l4.2 4.2' }));
}

const FILE_KINDS = [
  { key: 'sc', label: 'Design (SolidCraft)', ext: 'SC', icon: 'edit' },
  { key: 'stl', label: 'Mesh', ext: 'STL', icon: 'cube' },
  { key: 'threemf', label: 'Project', ext: '3MF', icon: 'layers' },
];

/** Model file entries are {id, name, size, downloadUrl} on the real server; older data used plain names. */
function fileEntry(v) {
  if (!v) return null;
  if (typeof v === 'string') return { name: v, size: null, downloadUrl: null };
  return { name: v.name || '', size: Number.isFinite(v.size) ? v.size : null, downloadUrl: v.downloadUrl || null };
}

/** "snowman" -> "Snowman", "desk-organizer" -> "Desk organizer" (display only). */
export function prettyName(name = '') {
  const s = String(name).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : 'Untitled';
}

function updatedLabel(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hours = (Date.now() - d.getTime()) / 3600000;
  if (hours < 24) return `Updated ${fmt.ago(iso)}`;
  return `Updated ${fmt.dayLabel(iso) === 'Yesterday' ? 'yesterday' : fmt.date(iso)}`;
}

function chipsFor(model) {
  const f = model.files || {};
  return [
    f.stl ? chip('STL', 'muted') : null,
    f.threemf ? chip('3MF', 'muted') : null,
    model.sliced ? chip('Sliced', 'accent') : null,
  ].filter(Boolean);
}

function slicedItem(model) {
  const s = model.sliced;
  if (!s) return null;
  return {
    id: s.id,
    name: s.name || prettyName(model.name),
    thumbUrl: s.thumbUrl || model.renders?.[0] || null,
    plates: s.plates || [],
    printTimeSec: s.printTimeSec,
    weightG: s.weightG,
    printable: s.printable !== false,
  };
}

/** The plate numbers of a model's sliced file. */
function slicedPlates(model) {
  return [...new Set((model.sliced?.plates || []).map((p) => p && p.index).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
}

/** Add to queue: a file with several plates asks which plate, or all of them (one queue job each). */
function addToQueue(model, button) {
  const s = model.sliced;
  if (!s?.id) return;
  const plates = slicedPlates(model);
  if (plates.length > 1) {
    actionSheet({
      title: 'Add which plate to the queue?',
      actions: [
        ...plates.map((n) => ({ label: `Plate ${n}`, icon: 'plate', onSelect: () => queuePlates(model, button, [n], true) })),
        { label: `All ${plates.length} plates`, icon: 'queue', onSelect: () => queuePlates(model, button, plates, true) },
      ],
    });
    return;
  }
  queuePlates(model, button, [plates[0] || 1], false);
}

async function queuePlates(model, button, plates, several) {
  const s = model.sliced;
  const idle = () => { button.disabled = false; clear(button, icon('queue', { size: 18 }), h('span', null, 'Add to queue')); };
  if (button) { button.disabled = true; clear(button, spinner(16), h('span', null, 'Adding…')); }
  let added = 0;
  let lastMessage = '';
  try {
    for (const plate of plates) {
      const res = await postJSON('/api/queue', { op: 'add', fileId: s.id, plate });
      lastMessage = res?.message || '';
      added += 1;
    }
    toast(plates.length > 1 ? `Added all ${plates.length} plates of ${s.name || prettyName(model.name)} to the queue.` : lastMessage || 'Added to the queue.', 'ok');
    // With several plates the person may still add another one.
    if (button) { if (several) idle(); else clear(button, icon('check', { size: 18 }), h('span', null, 'In the queue')); }
  } catch (err) {
    toast(added ? `${err.message} ${added} of ${plates.length} plates were added before that.` : err.message, 'error');
    if (button) idle();
  }
}

// ---------------------------------------------------------------------------
// Details sheet
// ---------------------------------------------------------------------------

function carousel(model) {
  const renders = model.renders || [];
  if (!renders.length) {
    return h('div', { class: 'carousel empty' }, h('div', { class: 'carousel-ph' }, icon('cube', { size: 44, stroke: 1.3 }), h('span', null, 'No render yet')));
  }
  const track = h('div', { class: 'carousel-track', tabindex: '0', 'aria-label': 'Renders' },
    renders.map((url, i) => h('div', { class: 'carousel-slide' }, thumbImg(url, { cls: 'carousel-img', alt: `${prettyName(model.name)}, view ${i + 1}` }))));
  if (renders.length === 1) return h('div', { class: 'carousel' }, track);
  const dots = h('div', { class: 'carousel-dots', role: 'tablist', 'aria-label': 'Choose a view' },
    renders.map((_, i) => h('button', {
      class: ['carousel-dot', i === 0 && 'active'], type: 'button', role: 'tab', 'aria-label': `View ${i + 1}`,
      onClick: () => track.scrollTo({ left: i * track.clientWidth, behavior: 'smooth' }),
    })));
  const arrow = (dir) => h('button', {
    class: ['carousel-arrow', dir < 0 ? 'prev' : 'next'], type: 'button', 'aria-label': dir < 0 ? 'Previous view' : 'Next view',
    onClick: () => track.scrollBy({ left: dir * track.clientWidth, behavior: 'smooth' }),
  }, icon(dir < 0 ? 'chevron-left' : 'chevron-right', { size: 20 }));
  track.addEventListener('scroll', () => {
    const i = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    [...dots.children].forEach((d, k) => d.classList.toggle('active', k === i));
  }, { passive: true });
  return h('div', { class: 'carousel' }, track, arrow(-1), arrow(1), dots);
}

function infoRow(label, value, { icon: ic } = {}) {
  return h('div', { class: 'info-row' },
    ic ? h('span', { class: 'info-row-icon' }, icon(ic, { size: 20 })) : null,
    h('span', { class: 'info-row-label' }, label),
    h('span', { class: 'info-row-value' }, value));
}

export function openModelSheet(model) {
  const item = slicedItem(model);
  const s = model.sliced;
  const files = FILE_KINDS.map((k) => ({ ...k, entry: fileEntry(model.files?.[k.key]) })).filter((k) => k.entry);

  const fileRows = files.map((k) => h('div', { class: 'info-row file-row' },
    h('span', { class: 'info-row-icon' }, icon(k.icon, { size: 20 })),
    h('span', { class: 'info-row-label' }, h('span', { class: 'file-row-name' }, k.entry.name), h('small', null, [k.label, k.entry.size != null ? fmt.bytes(k.entry.size) : null].filter(Boolean).join(' · '))),
    k.entry.downloadUrl ? h('a', { class: 'icon-btn', href: k.entry.downloadUrl, download: '', 'aria-label': `Download ${k.entry.name}`, title: 'Download' }, icon('download', { size: 20 })) : null));
  if (s) {
    fileRows.push(h('div', { class: 'info-row file-row' },
      h('span', { class: 'info-row-icon' }, icon('files', { size: 20 })),
      h('span', { class: 'info-row-label' }, h('span', { class: 'file-row-name' }, `${s.name || prettyName(model.name)}.gcode.3mf`), h('small', null, ['Sliced, ready to print', Number.isFinite(s.size) ? fmt.bytes(s.size) : null].filter(Boolean).join(' · '))),
      s.downloadUrl ? h('a', { class: 'icon-btn', href: s.downloadUrl, download: '', 'aria-label': 'Download the sliced file', title: 'Download' }, icon('download', { size: 20 })) : null));
  }

  const plates = (s?.plates || []).filter((p) => p && Number.isFinite(p.index));
  const sliceInfo = s
    ? h('section', { class: 'ms-section' },
      h('h3', { class: 'ms-h' }, 'Slice info'),
      h('div', { class: 'ms-stats' },
        h('div', { class: 'ms-stat' }, icon('clock', { size: 20 }), h('div', null, h('b', null, Number.isFinite(s.printTimeSec) ? fmt.hours(s.printTimeSec) : '—'), h('span', null, 'Print time'))),
        h('div', { class: 'ms-stat' }, icon('weight', { size: 20 }), h('div', null, h('b', null, Number.isFinite(s.weightG) ? fmt.grams(s.weightG) : '—'), h('span', null, 'Filament'))),
        h('div', { class: 'ms-stat' }, icon('plate', { size: 20 }), h('div', null, h('b', null, String(s.plateCount ?? plates.length ?? 1)), h('span', null, (s.plateCount ?? plates.length) === 1 ? 'Plate' : 'Plates')))),
      plates.length > 1 ? h('div', { class: 'info-list ms-plates' }, plates.map((p) => infoRow(`Plate ${p.index}`,
        [Number.isFinite(p.printTimeSec) ? fmt.hours(p.printTimeSec) : null, Number.isFinite(p.weightG) ? fmt.grams(p.weightG) : null].filter(Boolean).join(' · ') || '—'))) : null,
      (plates[0]?.filaments || []).length ? h('div', { class: 'ms-filaments' }, plates.flatMap((p) => p.filaments || []).slice(0, 8).map((f) => h('span', { class: 'ms-fil' },
        h('span', { class: 'swatch', style: /^#[0-9a-f]{6}$/i.test(f.color || '') ? { background: f.color } : null }),
        [f.type, Number.isFinite(f.usedG) ? fmt.grams(f.usedG) : null].filter(Boolean).join(' ')))) : null)
    : h('div', { class: 'sheet-note-block' },
      h('p', { class: 'sheet-note' }, icon('info', { size: 16 }), sliceSource(model)
        ? 'Not sliced yet. Slice it here with Bambu Studio for your printer, or ask your agent to.'
        : 'Not sliced yet. Ask your agent to slice this model, then you can print it or add it to the queue here.'),
      sliceSource(model) ? h('button', { class: 'btn btn-primary btn-block', type: 'button', onClick: () => { sheet.close(); sliceModel({ fileId: sliceSource(model), name: model.name }); } }, icon('layers', { size: 18 }), 'Slice for my printer') : null);

  const queueBtn = h('button', { class: 'btn', type: 'button', disabled: !s?.id, onClick: (e) => addToQueue(model, e.currentTarget) }, icon('queue', { size: 18 }), h('span', null, 'Add to queue'));
  const printBtn = h('button', {
    class: 'btn btn-primary', type: 'button', disabled: !item || !item.printable,
    onClick: () => { sheet.close(); openPrintDialog({ fileId: item.id }, { item }); },
  }, icon('play', { size: 18 }), h('span', null, 'Start Print'));

  const sheet = openSheet({
    title: prettyName(model.name),
    className: 'sheet-model',
    content: h('div', { class: 'model-sheet' },
      carousel(model),
      h('div', { class: 'ms-meta' }, h('span', null, updatedLabel(model.updatedAt)), h('span', { class: 'ms-chips' }, chipsFor(model))),
      sliceInfo,
      fileRows.length ? h('section', { class: 'ms-section' }, h('h3', { class: 'ms-h' }, 'Files'), h('div', { class: 'info-list' }, fileRows)) : null,
      model.dir ? h('p', { class: 'ms-dir' }, icon('files', { size: 16 }), `In your workspace: ${model.dir}`) : null),
    footer: h('div', { class: 'btn-row' }, queueBtn, printBtn),
  });
  return sheet;
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

function modelCard(model, onOpen, onPrint) {
  const item = slicedItem(model);
  const stats = item
    ? [
      Number.isFinite(item.printTimeSec) ? h('span', { class: 'mc-stat' }, icon('clock', { size: 16 }), fmt.hours(item.printTimeSec)) : null,
      Number.isFinite(item.weightG) ? h('span', { class: 'mc-stat' }, icon('spool', { size: 16 }), fmt.grams(item.weightG)) : null,
    ].filter(Boolean)
    : [];
  return h('article', { class: 'design-card' },
    h('button', { class: 'design-main', type: 'button', 'aria-label': `${prettyName(model.name)}, details`, onClick: () => onOpen(model) },
      thumbImg(model.renders?.[0] || model.sliced?.thumbUrl, { cls: 'design-thumb', icon: 'cube', alt: '' }),
      h('span', { class: 'design-info' },
        h('span', { class: 'design-name' }, prettyName(model.name)),
        h('span', { class: 'design-sub' }, updatedLabel(model.updatedAt)),
        stats.length ? h('span', { class: 'design-stats' }, stats) : null,
        h('span', { class: 'design-chips' }, chipsFor(model)))),
    item
      ? h('button', { class: 'design-print', type: 'button', disabled: !item.printable, onClick: () => onPrint(model, item) }, 'Start Print')
      : sliceSource(model)
        ? h('button', { class: 'design-print', type: 'button', onClick: () => sliceModel({ fileId: sliceSource(model), name: model.name }) }, 'Slice')
        : h('button', { class: 'design-print muted', type: 'button', onClick: () => onOpen(model) }, 'Details'));
}

export function mount(root, ctx) {
  let models = null;
  let error = '';
  let query = ctx.params.q || '';

  const search = h('input', {
    class: 'search-input', type: 'search', placeholder: 'Search your models', value: query, 'aria-label': 'Search your models', autocomplete: 'off', spellcheck: 'false',
    onInput: (e) => { query = e.target.value; router.updateParams({ q: query || null }); render(); },
  });
  const header = pageHeader({
    title: 'Models',
    sub: 'Your own designs, ready to print',
    actions: [
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Upload a model', title: 'Upload a .3mf or .stl (for example a MakerWorld download)', onClick: () => pickAndUpload() }, icon('upload', { size: 24 })),
      h('a', { class: 'icon-btn', href: '#/files?tab=model', 'aria-label': 'Sliced files', title: 'Sliced files' }, icon('files', { size: 24 })),
    ],
  });
  const body = h('div', { class: 'models-body' });
  root.append(h('div', { class: 'page page-models' },
    header,
    h('label', { class: 'search' }, searchIcon(), search),
    body));

  function render() {
    if (!models && !error) {
      clear(body, h('div', { class: 'designs-grid', 'aria-busy': 'true' }, Array.from({ length: 4 }, () => h('div', { class: 'design-card skel-card' }, h('div', { class: 'skel skel-sq' }), h('div', { class: 'design-info' }, skeleton({ lines: 2 }))))));
      return;
    }
    if (error) {
      clear(body, emptyState({ icon: 'warning', title: 'Couldn’t load your models', text: error, action: h('button', { class: 'btn btn-primary', type: 'button', onClick: load }, icon('refresh', { size: 18 }), 'Try again') }));
      return;
    }
    if (!models.length) {
      clear(body, emptyState({
        icon: 'cube',
        title: 'No designs yet',
        text: 'Ask your agent to design a part, or upload a .3mf or .stl (a MakerWorld download, for example). Each design gets its own folder in ~/VibeEngineering/models and shows up here.',
        action: h('button', { class: 'btn btn-primary', type: 'button', onClick: () => pickAndUpload() }, icon('upload', { size: 18 }), 'Upload a model'),
      }));
      return;
    }
    const q = query.trim().toLowerCase();
    const list = q ? models.filter((m) => `${m.name} ${prettyName(m.name)}`.toLowerCase().includes(q)) : models;
    if (!list.length) {
      clear(body, emptyState({ icon: 'filter', title: 'No matches', text: `No design matches “${query.trim()}”.`, action: h('button', { class: 'btn', type: 'button', onClick: () => { query = ''; search.value = ''; router.updateParams({ q: null }); render(); } }, 'Clear search') }));
      return;
    }
    clear(body,
      h('div', { class: 'designs-grid' }, list.map((m) => modelCard(m, openModelSheet, (model, item) => openPrintDialog({ fileId: item.id }, { item })))),
      h('p', { class: 'files-count' }, `${list.length} ${list.length === 1 ? 'design' : 'designs'}`));
  }

  async function load() {
    models = null;
    error = '';
    render();
    try {
      const res = await getJSON('/api/models', { signal: ctx.signal });
      models = Array.isArray(res) ? res : res?.models || [];
    } catch (err) {
      if (err.name === 'AbortError') return;
      error = err.message;
    }
    render();
  }

  const onChanged = () => load();
  window.addEventListener('vibe:files-changed', onChanged);
  ctx.signal?.addEventListener?.('abort', () => window.removeEventListener('vibe:files-changed', onChanged));

  load();
}
