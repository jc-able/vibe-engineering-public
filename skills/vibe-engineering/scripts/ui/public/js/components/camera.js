/**
 * Live camera card: MJPEG from /api/camera/stream in an <img>.
 *
 * The stream only runs while somebody can see it, to save the printer's bandwidth:
 * it starts when the card is on screen (and auto live view is on, or the viewer pressed play),
 * and stops when the tab is hidden, the card scrolls away or the viewer presses pause.
 * Errors reconnect with backoff (1 s .. 30 s) and show a plain message.
 *
 *   createCameraCard() -> { el, update(state), destroy() }
 */
import { h, clear, icon, logoImg, store, getJSON, toast } from '../app.js';

const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const FIRST_FRAME_TIMEOUT = 15000;
const AUTO_LIVE_KEY = 'vibe.autoLive';

export function createCameraCard() {
  let img = null;
  let mode = 'stopped'; // stopped | loading | live | retry | blocked
  let userPaused = false;
  let userStarted = false;
  let onScreen = false;
  let pageVisible = !document.hidden;
  let attempts = 0;
  let retryTimer = null;
  let frameTimer = null;
  let frameDeadline = 0;
  let blockedReason = null; // {title, text}
  let lastError = '';
  let destroyed = false;
  let pseudoFs = false;
  let overrideUntil = 0; // after "Try again", ignore "camera unavailable" in the state for a while

  const media = h('div', { class: 'cam-media' });
  const posterText = h('div', { class: 'cam-poster-text' });
  const poster = h('div', { class: 'cam-poster' }, h('div', { class: 'cam-poster-logo' }, logoImg(40)), posterText);
  const msgTitle = h('div', { class: 'cam-msg-title' });
  const msgText = h('div', { class: 'cam-msg-text' });
  const retryBtn = h('button', { class: 'btn btn-sm cam-retry', type: 'button', onClick: () => retryNow() }, icon('refresh', { size: 16 }), 'Try again');
  const msg = h('div', { class: 'cam-msg', hidden: true }, msgTitle, msgText, retryBtn);
  const playBtn = h('button', { class: 'cam-play', type: 'button', 'aria-label': 'Start live view', onClick: () => togglePlay() }, icon('play', { size: 30 }));
  const liveBadge = h('span', { class: 'cam-live', hidden: true }, h('i'), 'Live');
  const loading = h('div', { class: 'cam-loading', hidden: true }, h('span', { class: 'spinner', style: { '--size': '28px' } }));
  const snapBtn = h('a', { class: 'cam-btn', href: '/api/camera/snapshot', download: 'snapshot.jpg', 'aria-label': 'Save a snapshot', title: 'Save a snapshot', onClick: onSnapshot }, icon('snapshot', { size: 22 }));
  const fsBtn = h('button', { class: 'cam-btn', type: 'button', 'aria-label': 'Full screen', title: 'Full screen', onClick: () => toggleFullscreen() }, icon('fullscreen', { size: 22 }));
  const tlPill = h('a', { class: 'cam-pill', href: '#/files?tab=timelapse' }, icon('timelapse', { size: 18 }), h('span', null, 'Timelapse'), icon('chevron-right', { size: 16, stroke: 2 }));
  const recPill = h('span', { class: 'cam-rec', hidden: true, title: 'Recording a time-lapse' }, h('i'), h('span', { class: 'cam-rec-text' }, 'REC'));

  const el = h('section', { class: 'cam-card', 'aria-label': 'Live camera' },
    media, poster, loading, msg,
    h('div', { class: 'cam-top' }, h('div', { class: 'cam-top-left' }, liveBadge, recPill), tlPill),
    h('div', { class: 'cam-bottom' }, playBtn, h('div', { class: 'cam-bottom-right' }, snapBtn, fsBtn)));

  // Tapping the picture area while stopped starts the stream (like the app).
  poster.addEventListener('click', () => { if (mode === 'stopped') togglePlay(); });

  // Until the settings arrive, use what this browser saw last time; with nothing saved, wait.
  // Guessing "on" would open an RTSP session on the printer at every load even with the setting off.
  function autoLive() {
    const s = store.settings?.settings;
    if (s) return s.autoLive !== false;
    try { return localStorage.getItem(AUTO_LIVE_KEY) === '1'; } catch { return false; }
  }

  function rememberAutoLive() {
    const s = store.settings?.settings;
    if (!s) return;
    try { localStorage.setItem(AUTO_LIVE_KEY, s.autoLive !== false ? '1' : '0'); } catch { /* private mode */ }
  }

  function wanted() {
    if (blockedReason || userPaused || !pageVisible || !onScreen) return false;
    return autoLive() || userStarted;
  }

  function setMode(next) {
    mode = next;
    el.dataset.mode = next;
    const live = next === 'live';
    liveBadge.hidden = !live;
    loading.hidden = next !== 'loading';
    poster.hidden = live || next === 'loading';
    const showMsg = next === 'retry' || next === 'blocked';
    msg.hidden = !showMsg;
    if (showMsg) poster.hidden = true;
    const playing = live || next === 'loading' || next === 'retry';
    clear(playBtn, icon(playing ? 'pause' : 'play', { size: playing ? 26 : 30 }));
    playBtn.setAttribute('aria-label', playing ? 'Pause live view' : 'Start live view');
    playBtn.hidden = next === 'blocked';
    snapBtn.classList.toggle('disabled', next === 'blocked');
    if (next === 'stopped') {
      posterText.textContent = userPaused ? 'Live view paused' : (pageVisible ? 'Tap to start live view' : 'Live view paused');
    }
  }

  function teardown() {
    clearTimeout(frameTimer);
    frameTimer = null;
    if (img) {
      img.onload = null;
      img.onerror = null;
      img.src = BLANK; // closes the HTTP stream
      img.remove();
      img = null;
    }
  }

  function stop() {
    clearTimeout(retryTimer);
    retryTimer = null;
    teardown();
    if (mode !== 'blocked') setMode('stopped');
  }

  function start() {
    if (destroyed) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    teardown();
    setMode('loading');
    const image = new Image();
    image.className = 'cam-img';
    image.alt = 'Live view of the printer';
    image.decoding = 'async';
    image.draggable = false;
    image.onerror = () => { if (img === image) failed(); };
    image.onload = () => { if (img === image) gotFrame(); };
    img = image;
    media.replaceChildren(image);
    image.src = `/api/camera/stream?t=${Date.now()}`;
    frameDeadline = Date.now() + FIRST_FRAME_TIMEOUT;
    pollFrame();
  }

  // Some browsers never fire `load` for a multipart stream, so also poll for the first frame.
  function pollFrame() {
    clearTimeout(frameTimer);
    frameTimer = setTimeout(() => {
      if (!img || mode !== 'loading') return;
      if (img.naturalWidth > 0) gotFrame();
      else if (Date.now() > frameDeadline) failed('The camera didn’t send a picture.');
      else pollFrame();
    }, 250);
  }

  function gotFrame() {
    if (mode === 'loading') {
      attempts = 0;
      setMode('live');
    }
  }

  async function failed(reason) {
    teardown();
    if (destroyed || !wanted()) { stop(); return; }
    attempts += 1;
    lastError = reason || '';
    if (attempts >= 2) {
      try {
        const st = await getJSON('/api/camera/status');
        if (st && st.available === false) {
          setBlocked({ title: 'Live view isn’t available', text: st.error || 'Turn on LAN Only Liveview on the printer, then try again.' });
          return;
        }
        if (st?.error) lastError = st.error;
      } catch (err) {
        lastError = err.message;
      }
    }
    if (destroyed || !wanted()) { stop(); return; }
    const delay = Math.min(30000, 1000 * 2 ** Math.min(attempts - 1, 5));
    msgTitle.textContent = 'Reconnecting to the camera…';
    msgText.textContent = lastError || 'The picture stopped. Trying again in a moment.';
    retryBtn.hidden = attempts < 2;
    setMode('retry');
    retryTimer = setTimeout(() => { if (wanted()) start(); else stop(); }, delay);
  }

  function setBlocked(reason) {
    blockedReason = reason;
    teardown();
    clearTimeout(retryTimer);
    msgTitle.textContent = reason.title;
    msgText.textContent = reason.text;
    retryBtn.hidden = !reason.retry;
    setMode('blocked');
  }

  function evaluate() {
    if (destroyed) return;
    const want = wanted();
    if (want && (mode === 'stopped')) start();
    else if (!want && mode !== 'stopped' && mode !== 'blocked') stop();
  }

  function retryNow() {
    blockedReason = null;
    overrideUntil = Date.now() + 20000;
    attempts = 0;
    userPaused = false;
    userStarted = true;
    start();
  }

  function togglePlay() {
    if (mode === 'stopped') {
      userPaused = false;
      userStarted = true;
      attempts = 0;
      if (!onScreen || !pageVisible) return;
      start();
    } else if (mode !== 'blocked') {
      userPaused = true;
      userStarted = false;
      stop();
    }
  }

  function onSnapshot(e) {
    if (mode === 'blocked') { e.preventDefault(); toast('The camera isn’t available right now.', 'warn'); return; }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    snapBtn.setAttribute('download', `printer-snapshot-${stamp}.jpg`);
  }

  function isFullscreen() {
    return document.fullscreenElement === el || document.webkitFullscreenElement === el || pseudoFs;
  }

  function setPseudoFs(on) {
    pseudoFs = on;
    el.classList.toggle('pseudo-fs', on);
    document.documentElement.classList.toggle('sheet-open', on);
    syncFsIcon();
  }

  function syncFsIcon() {
    const fs = isFullscreen();
    clear(fsBtn, icon(fs ? 'fullscreen-exit' : 'fullscreen', { size: 22 }));
    fsBtn.setAttribute('aria-label', fs ? 'Leave full screen' : 'Full screen');
  }

  async function toggleFullscreen() {
    if (isFullscreen()) {
      if (pseudoFs) setPseudoFs(false);
      else await (document.exitFullscreen?.() || document.webkitExitFullscreen?.());
      return;
    }
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (req) {
      try { await req.call(el); return; } catch { /* fall back below */ }
    }
    setPseudoFs(true); // iPhone Safari: no element full screen, so cover the page instead
  }

  const onFsChange = () => syncFsIcon();
  const onKey = (e) => { if (e.key === 'Escape' && pseudoFs) setPseudoFs(false); };
  const onVisibility = () => { pageVisible = !document.hidden; evaluate(); };
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);
  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('keydown', onKey);
  window.addEventListener('pagehide', stop);

  let io = null;
  if ('IntersectionObserver' in window) {
    io = new IntersectionObserver((entries) => {
      for (const entry of entries) onScreen = entry.isIntersecting && entry.intersectionRatio >= 0.15;
      evaluate();
    }, { threshold: [0, 0.15, 0.5] });
    io.observe(el);
  } else {
    onScreen = true;
  }
  const offSettings = store.on('settings', () => { rememberAutoLive(); evaluate(); });
  rememberAutoLive();

  setMode('stopped');

  return {
    el,
    update(state) {
      const status = state?.connection?.status;
      let reason = null;
      if (status === 'unconfigured') reason = { title: 'No printer set up yet', text: 'Ask your agent to set up the printer, or run “vibe.mjs configure”.' };
      else if (status === 'offline' || status === 'error') reason = { title: 'The printer is offline', text: 'Live view comes back when the printer reconnects.' };
      else if (state?.camera && state.camera.available === false && Date.now() > overrideUntil) reason = { title: 'Live view isn’t available', text: 'Turn on LAN Only Liveview on the printer, then try again.', retry: true };
      const key = reason ? reason.title : '';
      if (reason && (!blockedReason || blockedReason.title !== key)) setBlocked(reason);
      else if (!reason && blockedReason) {
        blockedReason = null;
        attempts = 0;
        setMode('stopped');
      }
      const rec = state?.recorder;
      recPill.hidden = !rec?.active;
      if (rec?.active) recPill.title = `Recording a time-lapse${rec.frames ? ` (${rec.frames} frames)` : ''}`;
      tlPill.classList.toggle('on', !!state?.camera?.timelapseEnabled || !!rec?.active);
      evaluate();
    },
    destroy() {
      destroyed = true;
      stop();
      if (pseudoFs) setPseudoFs(false);
      io?.disconnect();
      offSettings();
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('pagehide', stop);
    },
  };
}
