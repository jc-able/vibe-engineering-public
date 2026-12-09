/**
 * Current job card: thumbnail, name, plate and stage, big percent, time left, progress,
 * layer count, Skip / Pause or Resume / Stop, and the expandable Print Queue row.
 * Idle, offline and "not set up" states share the same card.
 *
 *   createJobCard() -> { el, update(state), destroy() }
 */
import {
  h, clear, icon, fmt, router, getJSON, postJSON, toast, confirmSheet, actionSheet,
  thumbImg, progressBar, spinner, chip,
} from '../app.js';

const QUEUE_KEY = 'vibe-queue-open';
const ACTIVE = new Set(['RUNNING', 'PAUSE', 'PREPARE']);

function readOpen() {
  try { return localStorage.getItem(QUEUE_KEY) === '1'; } catch { return false; }
}
function writeOpen(v) {
  try { localStorage.setItem(QUEUE_KEY, v ? '1' : '0'); } catch { /* ignore */ }
}

/**
 * Ask the person the printer tools' own question (a 409 with needsConfirm from /api/control or
 * /api/print). Resolves true only when they said yes.
 */
export function askPrinterCheck(prompt, { confirmText = 'I checked, go ahead' } = {}) {
  return confirmSheet({
    title: 'Check the printer first',
    body: h('div', null,
      h('p', { class: 'sheet-text' }, 'The printer tools want a person to check the printer before this goes ahead. They ask:'),
      h('p', { class: 'pd-notice', style: { marginTop: '10px', overflowWrap: 'anywhere' } }, prompt || 'Is it safe to go ahead?'),
      h('p', { class: 'sheet-text confirm-extra' }, 'Say yes only after you have checked. Nothing is sent to the printer until you do.')),
    confirmText,
    cancelText: 'Not now',
    safeFocus: true, // a stray Enter must not answer a safety question
  });
}

/**
 * POST a printer control. When the printer tools ask a question first, show it and, on a yes, send
 * the same request again with confirmed:true (the server answers that question yes for that call).
 * Throws an Error with .declined when the person said no.
 */
export async function postControl(body) {
  let next = body;
  for (let tries = 0; ; tries++) {
    try {
      return await postJSON('/api/control', next);
    } catch (err) {
      if (err.status !== 409 || !err.body?.needsConfirm || tries >= 3) throw err;
      const yes = await askPrinterCheck(err.body.prompt);
      if (!yes) throw Object.assign(new Error('Nothing was sent to the printer.'), { declined: true });
      next = { ...body, confirmed: true };
    }
  }
}

/** Run a printer control through the dashboard server and report the result. */
export async function runControl(body, { okText } = {}) {
  try {
    const res = await postControl(body);
    toast(res?.message || okText || 'Done.', 'ok');
    return true;
  } catch (err) {
    toast(err.message, err.declined ? 'info' : 'error');
    return false;
  }
}

export function openPrintFor({ queueId, fileId }) {
  if (typeof window.vibe?.openPrintDialog === 'function') window.vibe.openPrintDialog(queueId ? { queueId } : { fileId });
  else router.navigate(queueId ? '#/queue' : '#/files?tab=model');
}

export function createJobCard() {
  let lastKey = '';
  let pending = null; // 'pause' | 'resume'
  let stopping = false; // Stop never waits for Pause or Resume to finish
  let queueOpen = readOpen();
  let queueJobs = null;
  let queueError = '';
  let queueLoading = false;
  let queueCountSeen = null;
  let lastHistory;
  let historyLoaded = false;
  let state = null;
  const abort = new AbortController();

  const body = h('div', { class: 'job-body' });
  const queueList = h('div', { class: 'queue-list', id: 'queue-list' });
  const queueBadge = h('span', { class: 'badge', hidden: true });
  const queueChev = h('span', { class: 'queue-chev' }, icon('chevron-down', { size: 22 }));
  const queueRow = h('button', { class: 'queue-row', type: 'button', 'aria-expanded': String(queueOpen), 'aria-controls': 'queue-list', onClick: toggleQueue },
    h('span', { class: 'queue-row-title' }, 'Print Queue'), queueBadge, queueChev);
  const el = h('section', { class: 'card job-card', 'aria-label': 'Current print' }, body, h('div', { class: 'queue' }, queueRow, queueList));

  function toggleQueue() {
    queueOpen = !queueOpen;
    writeOpen(queueOpen);
    renderQueue();
    if (queueOpen) loadQueue();
  }

  async function loadQueue() {
    queueLoading = true;
    renderQueue();
    try {
      const jobs = await getJSON('/api/queue', { signal: abort.signal });
      queueJobs = Array.isArray(jobs) ? jobs : (jobs?.jobs || []);
      queueError = '';
    } catch (err) {
      if (err.name === 'AbortError') return;
      queueError = err.message;
    }
    queueLoading = false;
    renderQueue();
  }

  async function queueOp(payload, okText) {
    try {
      const res = await postJSON('/api/queue', payload);
      toast(res?.message || okText, 'ok');
      loadQueue();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // The server wants a 1-based position over the whole queue file (finished jobs included),
  // while this list shows unfinished jobs only.
  function fullPosition(activeIndex) {
    const all = queueJobs || [];
    const neighbour = all.filter((j) => j.status !== 'done')[activeIndex];
    return neighbour ? all.indexOf(neighbour) + 1 : activeIndex + 1;
  }

  function jobMore(job, index, count) {
    actionSheet({
      title: job.name,
      actions: [
        { label: 'Move up', icon: 'arrow-up', disabled: index === 0, onSelect: () => queueOp({ op: 'move', id: job.id, position: fullPosition(index - 1) }, 'Moved up.') },
        { label: 'Move down', icon: 'arrow-down', disabled: index >= count - 1, onSelect: () => queueOp({ op: 'move', id: job.id, position: fullPosition(index + 1) }, 'Moved down.') },
        { label: 'Open the queue', icon: 'queue', onSelect: () => router.navigate('#/queue') },
        {
          label: 'Remove from queue', icon: 'trash', danger: true,
          onSelect: async () => {
            const ok = await confirmSheet({ title: 'Remove this job?', body: `“${job.name}” will leave the queue. The file stays on this computer.`, confirmText: 'Remove', danger: true });
            if (ok) queueOp({ op: 'remove', id: job.id }, 'Removed from the queue.');
          },
        },
      ],
    });
  }

  function renderQueue() {
    queueRow.setAttribute('aria-expanded', String(queueOpen));
    el.classList.toggle('queue-open', queueOpen);
    const count = state?.queueCount ?? queueJobs?.filter((j) => j.status !== 'done').length ?? 0;
    queueBadge.hidden = !count;
    queueBadge.textContent = String(count);
    queueList.hidden = !queueOpen;
    if (!queueOpen) return;
    if (queueLoading && !queueJobs) { clear(queueList, h('div', { class: 'queue-empty' }, spinner(), ' Loading the queue…')); return; }
    if (queueError) {
      clear(queueList, h('div', { class: 'queue-empty' }, queueError, ' ', h('button', { class: 'link-btn', type: 'button', onClick: loadQueue }, 'Try again')));
      return;
    }
    const jobs = (queueJobs || []).filter((j) => j.status !== 'done');
    if (!jobs.length) {
      clear(queueList, h('div', { class: 'queue-empty' }, 'Nothing queued. Ask your agent to add a print, or use Add to queue on a model.'));
      return;
    }
    const printerBusy = ACTIVE.has(state?.job?.state);
    clear(queueList, jobs.map((job, i) => h('div', { class: 'queue-item' },
      thumbImg(job.thumbUrl, { cls: 'queue-thumb', icon: 'cube' }),
      h('div', { class: 'queue-item-main' },
        h('div', { class: 'queue-item-name' }, job.name || 'Untitled'),
        h('div', { class: 'queue-item-sub' },
          [job.copies > 1 ? `×${job.copies}` : null, job.plate ? `Plate ${job.plate}` : null, Number.isFinite(job.printTimeSec) ? fmt.hours(job.printTimeSec) : null, Number.isFinite(job.weightG) ? fmt.grams(job.weightG) : null].filter(Boolean).join(' · '),
          job.status && job.status !== 'queued' ? chip(job.status === 'printing' ? 'Printing' : job.status, job.status === 'printing' ? 'warn' : 'muted') : null)),
      h('button', {
        class: 'btn btn-sm btn-accent-text', type: 'button', disabled: printerBusy || job.status === 'printing',
        title: printerBusy ? 'The printer is busy' : 'Start this print',
        onClick: () => openPrintFor({ queueId: job.id }),
      }, 'Start'),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': `More for ${job.name}`, onClick: () => jobMore(job, i, jobs.length) }, icon('more', { size: 20 })))));
  }

  async function act(action) {
    if (action === 'stop') {
      if (stopping) return;
      const ok = await confirmSheet({ title: 'Stop this print?', body: 'The print stops now and can’t be resumed.', confirmText: 'Stop print', danger: true });
      if (!ok || stopping) return;
      stopping = true;
      lastKey = '';
      render();
      await runControl({ action, confirmed: true });
      stopping = false;
      lastKey = '';
      render();
      return;
    }
    if (pending || stopping) return;
    pending = action;
    lastKey = '';
    render();
    await runControl({ action });
    pending = null;
    lastKey = '';
    render();
  }

  function idleBody(job, conn) {
    let title = 'Ready to print';
    let sub = '';
    let tone = '';
    let action = h('a', { class: 'btn btn-primary btn-block', href: '#/files?tab=model' }, icon('files', { size: 20 }), 'Choose a file');
    let ph = 'printer';
    if (conn === 'unconfigured') {
      title = 'No printer set up yet';
      sub = 'Ask your agent to set up the printer, or run “vibe.mjs configure”.';
      action = null;
    } else if (conn === 'offline' || conn === 'error') {
      title = 'The printer is offline';
      sub = state?.connection?.message || 'Check that it is switched on and on the same network.';
      tone = 'muted';
      action = null;
      ph = 'wifi';
    } else if (conn === 'connecting') {
      title = 'Connecting to the printer…';
      action = null;
    } else if (job.state === 'FINISH') {
      sub = job.name ? `Last print finished: ${job.name}` : 'The last print finished.';
      tone = 'accent';
    } else if (job.state === 'FAILED' && job.stopped) {
      sub = job.name ? `Last print was stopped: ${job.name}` : 'The last print was stopped.';
      tone = 'muted';
    } else if (job.state === 'FAILED') {
      sub = job.name ? `Last print failed: ${job.name}` : 'The last print failed.';
      tone = 'danger';
    } else if (lastHistory) {
      const result = { finished: 'finished', failed: 'failed', cancelled: 'was stopped' }[lastHistory.result] || 'ended';
      sub = `Last print ${result}: ${lastHistory.name}${lastHistory.endedAt ? ` · ${fmt.dayLabel(lastHistory.endedAt)}` : ''}`;
      tone = lastHistory.result === 'failed' ? 'danger' : lastHistory.result === 'finished' ? 'accent' : 'muted';
    } else {
      sub = 'The build plate is waiting for the next job.';
    }
    const thumbUrl = job.state === 'FINISH' || job.state === 'FAILED' ? job.thumbUrl : lastHistory?.thumbUrl;
    return [
      h('div', { class: 'job-top' },
        thumbImg(conn === 'online' ? thumbUrl : null, { cls: 'job-thumb', icon: ph }),
        h('div', { class: 'job-info' },
          h('div', { class: 'job-name' }, title),
          sub ? h('div', { class: ['job-sub', 'job-last', tone && `tone-${tone}`] }, sub) : null)),
      action ? h('div', { class: 'job-actions single' }, action) : null,
    ];
  }

  function activeBody(job) {
    const pct = Number.isFinite(job.percent) ? Math.round(job.percent) : 0;
    const sub = [job.plate ? `Plate ${job.plate}` : null, job.stage || (job.state === 'PAUSE' ? 'Paused' : null)].filter(Boolean).join(' · ');
    const left = job.state === 'PREPARE' ? 'Getting ready…' : fmt.timeLeft(job.remainingMin);
    const pauseOrResume = job.canResume || job.state === 'PAUSE'
      ? h('button', { class: 'btn job-btn', type: 'button', disabled: !!pending || stopping || !job.canResume, onClick: () => act('resume') }, pending === 'resume' ? spinner() : icon('play', { size: 22 }), h('span', null, 'Resume'))
      : h('button', { class: 'btn job-btn', type: 'button', disabled: !!pending || stopping || !job.canPause, onClick: () => act('pause') }, pending === 'pause' ? spinner() : icon('pause', { size: 22 }), h('span', null, 'Pause'));
    return [
      h('div', { class: 'job-top' },
        thumbImg(job.thumbUrl, { cls: 'job-thumb', icon: 'cube', alt: '' }),
        h('div', { class: 'job-info' },
          h('div', { class: 'job-name', title: job.name || '' }, job.name || 'Printing'),
          sub ? h('div', { class: ['job-sub', job.state === 'PAUSE' && 'tone-warn'] }, sub) : null,
          h('div', { class: 'job-progress-row' },
            h('div', { class: 'job-pct' }, String(pct), h('small', null, '%')),
            h('div', { class: 'job-left', title: job.finishAt ? `Done around ${fmt.time(job.finishAt)}` : '' }, left)),
          progressBar(pct, { tone: job.state === 'PAUSE' ? 'warn' : null }),
          Number.isFinite(job.totalLayers) && job.totalLayers > 0
            ? h('div', { class: 'job-layer' }, `Layer ${job.layer ?? 0}/${job.totalLayers}`)
            : null)),
      h('div', { class: 'job-actions' },
        h('button', { class: 'btn job-btn', type: 'button', disabled: true, title: 'Skipping objects isn’t available here yet' }, icon('skip', { size: 22 }), h('span', null, 'Skip')),
        pauseOrResume,
        // Stop stays available while Pause or Resume is still waiting for the printer.
        h('button', { class: 'btn job-btn job-stop', type: 'button', disabled: stopping || !job.canStop, onClick: () => act('stop') }, stopping ? spinner() : h('span', { class: 'stop-square', 'aria-hidden': 'true' }), h('span', null, 'Stop'))),
    ];
  }

  function render() {
    const job = state?.job || {};
    const conn = state?.connection?.status || 'connecting';
    const active = conn === 'online' && ACTIVE.has(job.state);
    const key = JSON.stringify([conn, state?.connection?.message, active, job.state, job.name, job.plate, job.stage, Math.round(job.percent ?? 0), job.remainingMin, job.layer, job.totalLayers, job.thumbUrl, job.canPause, job.canResume, job.canStop, pending, stopping, lastHistory?.id]);
    if (key !== lastKey) {
      lastKey = key;
      el.classList.toggle('idle', !active);
      clear(body, active ? activeBody(job) : idleBody(job, conn));
    }
    renderQueue();
  }

  async function loadHistory() {
    historyLoaded = true;
    try {
      const list = await getJSON('/api/history', { signal: abort.signal });
      const entries = Array.isArray(list) ? list : (list?.entries || []);
      lastHistory = entries[0] || null;
      lastKey = '';
      render();
    } catch { /* history is optional */ }
  }

  if (queueOpen) loadQueue();

  return {
    el,
    update(next) {
      state = next;
      const idle = !ACTIVE.has(next?.job?.state);
      if (idle && !historyLoaded && next?.connection?.status === 'online') loadHistory();
      if (!idle) historyLoaded = false;
      // Refresh the open queue when the server says the queue changed.
      if (queueCountSeen !== null && next?.queueCount !== queueCountSeen && queueOpen) loadQueue();
      queueCountSeen = next?.queueCount ?? null;
      render();
    },
    destroy() { abort.abort(); },
  };
}
