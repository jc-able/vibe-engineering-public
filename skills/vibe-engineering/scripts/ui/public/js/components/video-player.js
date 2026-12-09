/**
 * In-page video player for time-lapses: a sheet (dialog on wide screens) with
 * <video controls playsinline autoplay>, the title, date, size and a Download link.
 * Closing the sheet pauses the video and lets go of the connection.
 *
 *   openVideoPlayer(item) -> sheet
 *     item: { name, mediaUrl, downloadUrl?, thumbUrl?, mtime?, size?, durationSec? }
 *   mediaUrlFor(fileId), downloadUrlFor(fileId)   URLs for an opaque file id (history entries)
 */
import { h, clear, icon, fmt, openSheet, spinner, store } from '../app.js';

export const mediaUrlFor = (id) => `/api/files/media?id=${encodeURIComponent(id)}`;
export const downloadUrlFor = (id) => `/api/files/download?id=${encodeURIComponent(id)}`;

export function openVideoPlayer(item = {}) {
  const name = item.name || 'Time-lapse';
  const stage = h('div', { class: 'video-stage' });
  const status = h('div', { class: 'video-status', hidden: true });
  let video = null;

  const check = new AbortController();
  const showProblem = (text, { download = true } = {}) => {
    if (video) {
      try { video.pause(); } catch { /* ignore */ }
      video.controls = false; // nothing to play: the browser's own spinner and controls would show through
    }
    status.hidden = false;
    clear(status,
      icon('warning', { size: 22 }),
      h('div', { class: 'video-status-text' }, text),
      download && item.downloadUrl ? h('a', { class: 'btn btn-sm', href: item.downloadUrl, download: '' }, icon('download', { size: 18 }), 'Download instead') : null);
  };

  // Browsers report an HTTP error on a video source as "format not supported" (code 4),
  // so ask the server for the first byte before blaming the format.
  async function explainError() {
    let res = null;
    try {
      res = await fetch(item.mediaUrl, { headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal: check.signal });
      res.body?.cancel().catch(() => {});
    } catch (err) {
      if (err?.name === 'AbortError') return;
      showProblem('The video couldn’t be loaded. Can’t reach the dashboard server. Is it still running?', { download: false });
      return;
    }
    if (check.signal.aborted) return;
    if (res.ok) {
      showProblem('This browser can’t play this video format. Download it and open it in a video app.');
    } else if (res.status === 401) {
      store.markSignedOut();
    } else if (res.status === 404 || res.status === 410) {
      showProblem('This time-lapse couldn’t be loaded. It may have been moved or deleted.', { download: false });
    } else if (res.status === 503 || res.status === 502 || res.status === 504) {
      showProblem('This time-lapse couldn’t be loaded. The printer isn’t reachable right now, so try again later.', { download: false });
    } else {
      showProblem(`This time-lapse couldn’t be loaded (the dashboard answered ${res.status}).`, { download: false });
    }
  }

  if (!item.mediaUrl) {
    showProblem('This video can’t be played here.');
  } else {
    const loading = h('div', { class: 'video-loading' }, spinner(28));
    video = h('video', {
      class: 'video-el',
      controls: true,
      playsinline: true,
      'webkit-playsinline': true,
      autoplay: true,
      preload: 'metadata',
      poster: item.thumbUrl || null,
      src: item.mediaUrl,
      'aria-label': name,
    });
    video.addEventListener('loadeddata', () => loading.remove(), { once: true });
    video.addEventListener('canplay', () => {
      loading.remove();
      if (!video.paused) return;
      // Autoplay with sound can be refused; muted playback is always allowed (time-lapses are silent anyway).
      const p = video.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          video.muted = true;
          video.play().catch(() => { /* the user can press play */ });
        });
      }
    }, { once: true });
    video.addEventListener('error', () => {
      loading.remove();
      if (!check.signal.aborted) explainError(); // aborted: the sheet was closed and let go of the source
    });
    stage.append(video, loading);
  }
  stage.append(status);

  const meta = [
    item.mtime ? fmt.dateTime(item.mtime) : null,
    Number.isFinite(item.durationSec) ? fmt.duration(item.durationSec) : null,
    Number.isFinite(item.size) ? fmt.bytes(item.size) : null,
  ].filter(Boolean);

  const content = h('div', { class: 'video-player' },
    stage,
    h('div', { class: 'video-meta' },
      h('div', { class: 'video-meta-text' },
        meta.length ? h('div', { class: 'video-sub' }, meta.join(' · ')) : null),
      item.downloadUrl
        ? h('a', { class: 'btn btn-sm video-download', href: item.downloadUrl, download: '', 'aria-label': `Download ${name}` }, icon('download', { size: 18 }), h('span', null, 'Download'))
        : null));

  const sheet = openSheet({
    title: name,
    label: `Video: ${name}`,
    className: 'sheet-video',
    content,
    onClose: () => {
      check.abort();
      if (!video) return;
      try {
        video.pause();
        // Dropping the source ends the HTTP range requests right away.
        video.removeAttribute('src');
        video.load();
      } catch { /* ignore */ }
    },
  });
  return sheet;
}
