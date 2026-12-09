/**
 * Small pure readers for the files the dashboard shows:
 *   - zip archives (a sliced .gcode.3mf is a zip): central directory, stored and deflated entries
 *   - Bambu Studio's Metadata/slice_info.config (print time, grams, filaments per plate)
 *   - the length of an MP4 (moov/mvhd), wherever the moov box sits in the file
 *
 * No dependencies beyond node:zlib and node:fs, so the unit tests run anywhere.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (to check what we inflate)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf, prev = 0) {
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Zip reader
// ---------------------------------------------------------------------------

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX_ENTRIES = 100000;
/** Default ceiling for one inflated entry, so a hostile archive can't fill memory. */
export const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;

function u64(buf, at) {
  const v = buf.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('This zip file is too large to read.');
  return Number(v);
}

/**
 * Read a zip from any random-access source: { size, read(offset, length) -> Buffer }.
 * Returns { entries, names(), find(name), has(name), read(nameOrEntry, {maxBytes}) -> Buffer|null }.
 */
export function openZip(source) {
  const size = source.size;
  if (size < 22) throw new Error('This is not a zip file (too short).');
  // The end-of-central-directory record sits in the last 22..65557 bytes.
  const tailLen = Math.min(size, 22 + 0xffff);
  const tail = source.read(size - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('This is not a zip file (no end-of-archive record).');
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);

  // ZIP64: the real values live in a separate record pointed to by a locator just before the EOCD.
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    if (eocd < 20 || tail.readUInt32LE(eocd - 20) !== SIG_ZIP64_LOCATOR) {
      throw new Error('This zip file uses the ZIP64 format without its locator record, which is not supported.');
    }
    const z64At = u64(tail, eocd - 20 + 8);
    const z64 = source.read(z64At, 56);
    if (z64.length < 56 || z64.readUInt32LE(0) !== SIG_ZIP64_EOCD) throw new Error('This zip file has a damaged ZIP64 record.');
    count = u64(z64, 32);
    cdSize = u64(z64, 40);
    cdOffset = u64(z64, 48);
  }
  if (count > MAX_ENTRIES) throw new Error(`This zip file lists ${count} entries, more than this reader allows.`);
  if (cdOffset + cdSize > size) throw new Error('This zip file is truncated (the central directory is past the end).');

  const cd = source.read(cdOffset, cdSize);
  const entries = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL) throw new Error('This zip file has a damaged central directory.');
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    const dosTime = cd.readUInt16LE(p + 12);
    const dosDate = cd.readUInt16LE(p + 14);
    const crc = cd.readUInt32LE(p + 16);
    let compressedSize = cd.readUInt32LE(p + 20);
    let uncompressedSize = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let localOffset = cd.readUInt32LE(p + 42);
    const nameBuf = cd.subarray(p + 46, p + 46 + nameLen);
    const name = nameBuf.toString(flags & 0x800 ? 'utf8' : 'latin1');
    // ZIP64 extra field (id 0x0001): 64-bit values for whichever fields were maxed out, in order.
    const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
    for (let e = 0; e + 4 <= extra.length; ) {
      const id = extra.readUInt16LE(e);
      const len = extra.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (uncompressedSize === 0xffffffff && q + 8 <= e + 4 + len) (uncompressedSize = u64(extra, q)), (q += 8);
        if (compressedSize === 0xffffffff && q + 8 <= e + 4 + len) (compressedSize = u64(extra, q)), (q += 8);
        if (localOffset === 0xffffffff && q + 8 <= e + 4 + len) localOffset = u64(extra, q);
      }
      e += 4 + len;
    }
    const mtime = new Date(1980 + (dosDate >> 9), ((dosDate >> 5) & 15) - 1, dosDate & 31, dosTime >> 11, (dosTime >> 5) & 63, (dosTime & 31) * 2);
    entries.push({ name, method, flags, crc, compressedSize, size: uncompressedSize, localOffset, mtime, dir: name.endsWith('/') });
    p += 46 + nameLen + extraLen + commentLen;
  }

  const byName = new Map(entries.map(e => [e.name, e]));

  function read(ref, { maxBytes = DEFAULT_MAX_ENTRY_BYTES, verify = true } = {}) {
    const entry = typeof ref === 'string' ? byName.get(ref) : ref;
    if (!entry) return null;
    if (entry.flags & 1) throw new Error(`${entry.name} is encrypted, which is not supported.`);
    if (entry.size > maxBytes) throw new Error(`${entry.name} is ${entry.size} bytes, more than the ${maxBytes}-byte limit.`);
    const head = source.read(entry.localOffset, 30);
    if (head.length < 30 || head.readUInt32LE(0) !== SIG_LOCAL) throw new Error(`${entry.name} has a damaged local header.`);
    const dataAt = entry.localOffset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    if (dataAt + entry.compressedSize > size) throw new Error(`${entry.name} is truncated.`);
    const raw = source.read(dataAt, entry.compressedSize);
    let data;
    if (entry.method === 0) data = raw;
    else if (entry.method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) });
    else throw new Error(`${entry.name} uses compression method ${entry.method}, which is not supported (only stored and deflate).`);
    if (data.length !== entry.size) throw new Error(`${entry.name} unpacked to the wrong size.`);
    if (verify && crc32(data) !== entry.crc) throw new Error(`${entry.name} failed its checksum (the file may be damaged).`);
    return data;
  }

  return {
    entries,
    names: () => entries.map(e => e.name),
    find: name => byName.get(name) || null,
    has: name => byName.has(name),
    read,
  };
}

/** Read a zip that is already in memory. */
export function readZip(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  return openZip({ size: buf.length, read: (offset, length) => buf.subarray(offset, offset + length) });
}

/**
 * Read a zip file on disk. Only the central directory and the entries you ask for are read,
 * so a 200 MB .gcode.3mf costs a few kilobytes to list and one entry to unpack.
 * Each read opens and closes the file, so callers never have to close anything.
 */
export function readZipFile(file) {
  const size = fs.statSync(file).size;
  return openZip({
    size,
    read(offset, length) {
      const fd = fs.openSync(file, 'r');
      try {
        return readAt(fd, offset, length);
      } finally {
        fs.closeSync(fd);
      }
    },
  });
}

function readAt(fd, offset, length) {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

// ---------------------------------------------------------------------------
// Bambu Studio slice_info.config
// ---------------------------------------------------------------------------

function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function xmlAttrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = xmlUnescape(m[2] ?? m[3]);
  return out;
}

const num = v => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round2 = n => Math.round(n * 100) / 100;

/**
 * Parse Metadata/slice_info.config from a sliced .3mf.
 * -> { plates:[{index, printTimeSec, weightG, filaments:[{type, color, usedG}]}], printTimeSec, weightG }
 */
export function parseSliceInfo(xmlText) {
  const xml = String(xmlText || '');
  const plates = [];
  for (const m of xml.matchAll(/<plate\b[^>]*>([\s\S]*?)<\/plate>/g)) {
    const body = m[1];
    const meta = {};
    for (const t of body.matchAll(/<metadata\b[^>]*\/?>/g)) {
      const a = xmlAttrs(t[0]);
      if (a.key !== undefined) meta[a.key] = a.value;
    }
    const filaments = [];
    for (const t of body.matchAll(/<filament\b[^>]*\/?>/g)) {
      const a = xmlAttrs(t[0]);
      const color = /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(a.color || '') ? '#' + a.color.replace('#', '').slice(0, 6).toUpperCase() : null;
      filaments.push({ id: num(a.id), type: a.type || null, color, sku: a.tray_info_idx || null, usedG: num(a.used_g) === null ? null : round2(num(a.used_g)), usedM: num(a.used_m) });
    }
    const index = num(meta.index) ?? plates.length + 1;
    const printTimeSec = num(meta.prediction);
    let weightG = num(meta.weight);
    if (weightG === null && filaments.some(f => f.usedG !== null)) weightG = filaments.reduce((s, f) => s + (f.usedG || 0), 0);
    plates.push({ index, printTimeSec: printTimeSec === null ? null : Math.round(printTimeSec), weightG: weightG === null ? null : round2(weightG), filaments });
  }
  plates.sort((a, b) => a.index - b.index);
  const known = key => plates.some(p => p[key] !== null);
  return {
    plates,
    printTimeSec: known('printTimeSec') ? plates.reduce((s, p) => s + (p.printTimeSec || 0), 0) : null,
    weightG: known('weightG') ? round2(plates.reduce((s, p) => s + (p.weightG || 0), 0)) : null,
  };
}

// ---------------------------------------------------------------------------
// MP4 duration
// ---------------------------------------------------------------------------

/** Walk sibling boxes in buf[start, end); returns [{type, start, headerSize, end}]. */
function boxes(buf, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let header = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      const big = buf.readBigUInt64BE(p + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) break;
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header) break;
    out.push({ type, start: p, headerSize: header, end: Math.min(p + size, end), complete: p + size <= end });
    p += size;
  }
  return out;
}

function mvhdDuration(buf, box) {
  const at = box.start + box.headerSize;
  if (at + 4 > box.end) return null;
  const version = buf[at];
  let timescale;
  let duration;
  if (version === 1) {
    if (at + 32 > box.end) return null;
    timescale = buf.readUInt32BE(at + 20);
    const d = buf.readBigUInt64BE(at + 24);
    duration = d === 0xffffffffffffffffn ? null : Number(d);
  } else {
    if (at + 20 > box.end) return null;
    timescale = buf.readUInt32BE(at + 12);
    const d = buf.readUInt32BE(at + 16);
    duration = d === 0xffffffff ? null : d;
  }
  if (!timescale || duration === null) return null;
  return duration / timescale;
}

/** Length of a fragmented MP4 from moov/mvex/mehd, given the mvhd timescale. */
function mehdDuration(buf, moov, timescale) {
  for (const b of boxes(buf, moov.start + moov.headerSize, moov.end)) {
    if (b.type !== 'mvex') continue;
    for (const c of boxes(buf, b.start + b.headerSize, b.end)) {
      if (c.type !== 'mehd') continue;
      const at = c.start + c.headerSize;
      const v = buf[at];
      const d = v === 1 ? Number(buf.readBigUInt64BE(at + 4)) : buf.readUInt32BE(at + 4);
      return timescale ? d / timescale : null;
    }
  }
  return null;
}

function durationFromMoov(buf, moov) {
  for (const b of boxes(buf, moov.start + moov.headerSize, moov.end)) {
    if (b.type !== 'mvhd') continue;
    const d = mvhdDuration(buf, b);
    if (d) return d;
    // Fragmented files leave mvhd at 0 and put the length in mvex/mehd.
    const at = b.start + b.headerSize;
    const timescale = buf[at] === 1 ? buf.readUInt32BE(at + 20) : buf.readUInt32BE(at + 12);
    return mehdDuration(buf, moov, timescale);
  }
  return null;
}

/** Seconds of video in an MP4/MOV held in memory, or null. Finds moov before or after mdat. */
export function mp4DurationSec(buffer) {
  if (!buffer || buffer.length < 16) return null;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  for (const b of boxes(buf, 0, buf.length)) {
    if (b.type === 'moov') return durationFromMoov(buf, b);
  }
  return null;
}

/**
 * Seconds of video in an MP4 on disk, reading only the box headers and the moov box
 * (a 10 MB time-lapse costs a few kilobytes). null when it can't tell.
 */
export function mp4DurationFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    let p = 0;
    while (p + 8 <= size) {
      const h = readAt(fd, p, 16);
      if (h.length < 8) return null;
      let boxSize = h.readUInt32BE(0);
      const type = h.toString('latin1', 4, 8);
      if (boxSize === 1) {
        if (h.length < 16) return null;
        boxSize = Number(h.readBigUInt64BE(8));
      } else if (boxSize === 0) boxSize = size - p;
      if (boxSize < 8) return null;
      if (type === 'moov') {
        if (boxSize > 64 * 1024 * 1024) return null;
        return mp4DurationSec(readAt(fd, p, Math.min(boxSize, size - p)));
      }
      p += boxSize;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
