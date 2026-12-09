/**
 * Upload a model from this phone or computer, then print or slice it.
 *
 * This replaces sending a MakerWorld model to the printer through the cloud: download the .3mf in the
 * browser (or AirDrop it), upload it here, and the dashboard prints it over the local network.
 *   sliced .gcode.3mf          -> saved to the workspace's sliced/ folder, ready to print
 *   project .3mf or .stl       -> saved as a model; "Slice for my printer" runs Bambu Studio on this computer
 *
 *   pickAndUpload()                 opens the file picker, uploads, then offers Print or Slice
 *   sliceModel({fileId, name})      slices a model on this computer; resolves to the sliced file id or null
 */
import { h, clear, icon, openSheet, toast, postJSON, fmt, spinner, store } from '../app.js';
import { openPrintDialog } from './print-dialog.js';

const ACCEPT = '.3mf,.stl,model/3mf,model/stl,application/vnd.ms-pki.stl';

export function pickAndUpload() {
  const input = h('input', { type: 'file', accept: ACCEPT, style: { display: 'none' } });
  input.addEventListener('change', () => {
    const file = input.files && input.files[0];
    input.remove();
    if (file) uploadFile(file);
  });
  document.body.append(input);
  input.click();
}

/** -> { promise, abort() }. The promise rejects with err.cancelled = true after abort(). */
function sendFile(file, onProgress, onSent) {
  const xhr = new XMLHttpRequest();
  const promise = new Promise((resolve, reject) => {
    xhr.open('POST', `/api/upload?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('X-Vibe-UI', '1');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.upload.onload = () => onSent?.();
    xhr.onload = () => {
      const body = xhr.response || {};
      if (xhr.status === 401) store.markSignedOut();
      if (xhr.status >= 200 && xhr.status < 300 && body.ok !== false) resolve(body);
      else reject(new Error(body.error || body.message || `The upload failed (${xhr.status}).`));
    };
    xhr.onerror = () => reject(new Error('Can’t reach the dashboard server. Is it still running?'));
    xhr.onabort = () => reject(Object.assign(new Error('The upload was cancelled.'), { cancelled: true }));
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
}

function uploadFile(file) {
  if (!/\.(3mf|stl)$/i.test(file.name)) {
    toast('Choose a .3mf or .stl file.', 'warn');
    return;
  }
  const bar = h('div', { class: 'upload-bar-fill', style: { width: '0%' } });
  const pct = h('span', { class: 'upload-pct' }, '0%');
  const content = h('div', { class: 'upload-body' },
    h('div', { class: 'upload-file' }, icon('cube', { size: 22 }), h('div', { class: 'upload-file-main' },
      h('div', { class: 'upload-name' }, file.name),
      h('div', { class: 'upload-sub' }, fmt.bytes(file.size)))),
    h('div', { class: 'upload-bar', role: 'progressbar', 'aria-label': 'Upload progress' }, bar), pct);
  // The sheet can't be swiped or tapped away mid-upload; Cancel is the only way out.
  const cancelBtn = h('button', { class: 'btn btn-block', type: 'button', onClick: () => upload.abort() }, 'Cancel upload');
  const sheet = openSheet({ title: 'Uploading', content, footer: cancelBtn, className: 'sheet-upload', dismissible: false });
  const upload = sendFile(file, (p) => {
    const v = Math.round(p * 100);
    bar.style.width = `${v}%`;
    pct.textContent = v >= 100 ? 'Saving…' : `${v}%`;
  }, () => {
    // Every byte is on the computer and it's saving the file: cancelling now could leave the file
    // saved while the page says it was cancelled.
    cancelBtn.disabled = true;
    pct.textContent = 'Saving…';
  });
  upload.promise.then((res) => {
    sheet.close();
    changed();
    if (res.sliced) {
      toast(res.message || `${res.name} is ready to print.`, 'ok');
      openPrintDialog({ fileId: res.id });
    } else {
      offerSlice(res);
    }
  }).catch((err) => {
    sheet.close();
    toast(err.message, err.cancelled ? 'info' : 'error');
  });
}

function offerSlice(res) {
  const text = h('p', { class: 'sheet-text' },
    `${res.name} isn’t sliced yet. The dashboard can slice it with Bambu Studio on this computer, for your printer, using the model’s own plates and settings.`);
  const later = h('button', { class: 'btn', type: 'button', onClick: () => sheet.close() }, 'Later');
  const go = h('button', { class: 'btn btn-primary', type: 'button', onClick: () => { sheet.close(); sliceModel({ fileId: res.id, name: res.name }); } }, icon('layers', { size: 18 }), 'Slice for my printer');
  const sheet = openSheet({ title: 'Added to your models', content: text, footer: h('div', { class: 'btn-row' }, later, go), className: 'sheet-confirm' });
}

/** Pages that list files reload on this event. */
function changed() {
  window.dispatchEvent(new CustomEvent('vibe:files-changed'));
}

let busy = false;

export async function sliceModel({ fileId, name }) {
  if (busy) { toast('A model is already being sliced. Wait for it to finish.', 'warn'); return null; }
  busy = true;
  const status = h('div', { class: 'upload-body' },
    h('div', { class: 'upload-file' }, spinner(22), h('div', { class: 'upload-file-main' },
      h('div', { class: 'upload-name' }, `Slicing ${name || 'the model'}…`),
      h('div', { class: 'upload-sub' }, 'Bambu Studio is preparing it for your printer. This can take a few minutes. You can close this; you’ll get a message when it’s done.'))));
  const sheet = openSheet({ title: 'Slicing', content: status, className: 'sheet-upload' });
  try {
    const res = await postJSON('/api/slice', { fileId, name });
    sheet.close();
    changed();
    toast(res.message || 'Sliced.', 'ok');
    if (res.id) offerPrint(res.id, name);
    return res.id || null;
  } catch (err) {
    clear(status, h('p', { class: 'sheet-text' }, err.message));
    toast(err.message, 'error');
    return null;
  } finally {
    busy = false;
  }
}

function offerPrint(id, name) {
  const later = h('button', { class: 'btn', type: 'button', onClick: () => sheet.close() }, 'Later');
  const go = h('button', { class: 'btn btn-primary', type: 'button', onClick: () => { sheet.close(); openPrintDialog({ fileId: id }); } }, icon('play', { size: 18 }), 'Print it');
  const sheet = openSheet({
    title: 'Ready to print',
    content: h('p', { class: 'sheet-text' }, `${name || 'The model'} is sliced. It’s also in Files › Model on this computer.`),
    footer: h('div', { class: 'btn-row' }, later, go),
    className: 'sheet-confirm',
  });
}
