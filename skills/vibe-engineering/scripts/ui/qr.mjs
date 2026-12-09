/**
 * QR codes for the dashboard's "Open on your phone" link: an SVG for the page and
 * text for the terminal. Pure JavaScript, no dependencies, no I/O.
 *
 * Implements QR Code Model 2 (ISO/IEC 18004) in byte mode (UTF-8 text):
 * versions 1-40, error correction L/M/Q/H, Reed-Solomon over GF(256), block
 * interleaving, all eight masks scored with the four penalty rules, BCH format
 * information and version information (versions 7 and up).
 *
 * The matrix is matrix[y][x], true = dark module, without the quiet zone.
 */

// ---------------------------------------------------------------------------
// Tables (index 0 is unused so the version number is the index)
// ---------------------------------------------------------------------------

const ECC_LEVELS = ['L', 'M', 'Q', 'H'];

/** The two format-information bits for each level (L=01, M=00, Q=11, H=10). */
const ECC_FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 };

/** Error-correction codewords in each block, per level and version. */
const EC_CODEWORDS_PER_BLOCK = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
};

/** Number of error-correction blocks, per level and version. */
const EC_BLOCKS = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};

export const MIN_VERSION = 1;
export const MAX_VERSION = 40;

// ---------------------------------------------------------------------------
// Sizes and capacities
// ---------------------------------------------------------------------------

function checkEcc(ecc) {
  const level = String(ecc || 'M').toUpperCase();
  if (!ECC_LEVELS.includes(level)) throw new Error(`error correction must be L, M, Q or H (got ${ecc})`);
  return level;
}

/** Width of the symbol in modules (21 for version 1, +4 per version). */
export function symbolSize(version) {
  return version * 4 + 17;
}

/** Modules left for data and error correction after the function patterns. */
function rawDataModules(version) {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

/** Data codewords (bytes) available at this version and level. */
export function dataCodewords(version, ecc = 'M') {
  const level = checkEcc(ecc);
  return Math.floor(rawDataModules(version) / 8) - EC_CODEWORDS_PER_BLOCK[level][version] * EC_BLOCKS[level][version];
}

/** Bits used by the byte-mode character count. */
function countBits(version) {
  return version <= 9 ? 8 : 16;
}

/** Most bytes of text that fit at this version and level in byte mode. */
export function byteCapacity(version, ecc = 'M') {
  return Math.floor((dataCodewords(version, ecc) * 8 - 4 - countBits(version)) / 8);
}

/** Smallest version that holds `byteLength` bytes, or null when nothing does. */
export function chooseVersion(byteLength, ecc = 'M') {
  for (let v = MIN_VERSION; v <= MAX_VERSION; v++) {
    if (byteLength <= byteCapacity(v, ecc)) return v;
  }
  return null;
}

/** Centers of the alignment patterns along one axis. */
export function alignmentPositions(version) {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2;
  const result = [6];
  for (let pos = symbolSize(version) - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

// ---------------------------------------------------------------------------
// Reed-Solomon over GF(256), primitive polynomial x^8 + x^4 + x^3 + x^2 + 1
// ---------------------------------------------------------------------------

function gfMultiply(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

/** Generator polynomial (x - a^0)(x - a^1)...(x - a^(degree-1)), leading 1 dropped. */
function rsDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

/** Error-correction codewords: the remainder of data * x^degree divided by the generator. */
function rsRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift();
    result.push(0);
    for (let i = 0; i < divisor.length; i++) result[i] ^= gfMultiply(divisor[i], factor);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Data encoding
// ---------------------------------------------------------------------------

function utf8Bytes(text) {
  return Array.from(new TextEncoder().encode(String(text)));
}

/** Mode indicator, count, data, terminator and pad bytes for byte mode. */
function dataCodewordsFor(bytes, version, ecc) {
  const capacityBits = dataCodewords(version, ecc) * 8;
  const bits = [];
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, countBits(version));
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacityBits - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) put(pad, 8);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    out.push(byte);
  }
  return out;
}

/** Splits data into blocks, adds error correction to each and interleaves them. */
function interleave(data, version, ecc) {
  const numBlocks = EC_BLOCKS[ecc][version];
  const ecLen = EC_CODEWORDS_PER_BLOCK[ecc][version];
  const rawCodewords = Math.floor(rawDataModules(version) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const divisor = rsDivisor(ecLen);
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const len = shortBlockLen - ecLen + (i < numShortBlocks ? 0 : 1);
    const dat = data.slice(k, k + len);
    k += len;
    blocks.push({ dat, ec: rsRemainder(dat, divisor) });
  }
  const out = [];
  const maxData = shortBlockLen - ecLen + 1;
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.dat.length) out.push(b.dat[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const b of blocks) out.push(b.ec[i]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Format and version information
// ---------------------------------------------------------------------------

/** The 15 format bits (level + mask, BCH(15,5), XOR 0x5412). */
export function formatBits(ecc, mask) {
  const data = (ECC_FORMAT_BITS[checkEcc(ecc)] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** The 18 version bits (BCH(18,6)) for versions 7 and up. */
export function versionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

// ---------------------------------------------------------------------------
// Matrix building
// ---------------------------------------------------------------------------

const bit = (x, i) => ((x >>> i) & 1) !== 0;

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function grid(size, value) {
  return Array.from({ length: size }, () => new Array(size).fill(value));
}

/** Draws every function pattern; returns the modules and which ones are reserved. */
function functionPatterns(version) {
  const size = symbolSize(version);
  const modules = grid(size, false);
  const reserved = grid(size, false);
  const set = (x, y, dark) => {
    modules[y][x] = dark;
    reserved[y][x] = true;
  };
  // Timing patterns.
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Finder patterns with their separators.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, d !== 2 && d !== 4);
      }
    }
  }
  // Alignment patterns, except where they would overlap a finder.
  const pos = alignmentPositions(version);
  const n = pos.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) set(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  // Reserve the format areas (filled in after masking) and the dark module.
  drawFormat(modules, reserved, 0);
  // Version information.
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, bit(bits, i));
      set(b, a, bit(bits, i));
    }
  }
  return { size, modules, reserved };
}

/** Writes the 15 format bits in both copies, plus the always-dark module. */
function drawFormat(modules, reserved, bits) {
  const size = modules.length;
  const set = (x, y, dark) => {
    modules[y][x] = dark;
    reserved[y][x] = true;
  };
  for (let i = 0; i <= 5; i++) set(8, i, bit(bits, i));
  set(8, 7, bit(bits, 6));
  set(8, 8, bit(bits, 7));
  set(7, 8, bit(bits, 8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(bits, i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(bits, i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(bits, i));
  set(8, size - 8, true);
}

/** Places the codewords in the zigzag order, two columns at a time, skipping column 6. */
function placeCodewords(modules, reserved, codewords) {
  const size = modules.length;
  const totalBits = codewords.length * 8;
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (reserved[y][x] || i >= totalBits) continue;
        modules[y][x] = bit(codewords[i >>> 3], 7 - (i & 7));
        i++;
      }
    }
  }
}

function applyMask(modules, reserved, mask) {
  const fn = MASKS[mask];
  const size = modules.length;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!reserved[y][x] && fn(x, y)) modules[y][x] = !modules[y][x];
    }
  }
}

// ---------------------------------------------------------------------------
// Mask scoring (the four penalty rules)
// ---------------------------------------------------------------------------

// 1:1:3:1:1 finder look-alike with four light modules on one side.
const FINDER_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
const FINDER_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];

function lineScore(line) {
  let score = 0;
  // Rule 1: five or more same-colored modules in a row.
  let run = 1;
  for (let i = 1; i <= line.length; i++) {
    if (i < line.length && line[i] === line[i - 1]) {
      run++;
    } else {
      if (run >= 5) score += 3 + (run - 5);
      run = 1;
    }
  }
  // Rule 3: finder look-alikes. Modules outside the symbol count as light (the quiet zone).
  const padded = [0, 0, 0, 0, ...line, 0, 0, 0, 0];
  for (let i = 0; i + 11 <= padded.length; i++) {
    let a = true;
    let b = true;
    for (let k = 0; k < 11 && (a || b); k++) {
      if (padded[i + k] !== FINDER_A[k]) a = false;
      if (padded[i + k] !== FINDER_B[k]) b = false;
    }
    if (a) score += 40;
    if (b) score += 40;
  }
  return score;
}

/** Penalty score of a finished matrix; the encoder keeps the mask with the lowest. */
export function penaltyScore(modules) {
  const size = modules.length;
  const rows = modules.map((r) => r.map((m) => (m ? 1 : 0)));
  let score = 0;
  for (let y = 0; y < size; y++) score += lineScore(rows[y]);
  for (let x = 0; x < size; x++) score += lineScore(rows.map((r) => r[x]));
  // Rule 2: 2x2 blocks of one color.
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = rows[y][x];
      if (c === rows[y][x + 1] && c === rows[y + 1][x] && c === rows[y + 1][x + 1]) score += 3;
    }
  }
  // Rule 4: how far the share of dark modules is from 50%, in 5% steps.
  let dark = 0;
  for (const r of rows) for (const m of r) dark += m;
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  score += Math.max(0, k) * 10;
  return score;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Encodes text and returns the details: {version, ecc, mask, size, modules}.
 * Options: ecc 'L'|'M'|'Q'|'H' (default 'M'), mask 0-7 to force one (default: best score),
 * minVersion to never go smaller than that version.
 */
export function qrEncode(text, { ecc = 'M', mask = null, minVersion = MIN_VERSION } = {}) {
  const level = checkEcc(ecc);
  const bytes = utf8Bytes(text);
  let version = chooseVersion(bytes.length, level);
  if (version === null) {
    throw new Error(`text is too long for a QR code (${bytes.length} bytes; at most ${byteCapacity(MAX_VERSION, level)} with error correction ${level})`);
  }
  version = Math.max(version, Math.min(MAX_VERSION, Math.max(MIN_VERSION, Math.floor(minVersion) || MIN_VERSION)));
  if (mask !== null && mask !== undefined && !(Number.isInteger(mask) && mask >= 0 && mask <= 7)) {
    throw new Error(`mask must be a whole number from 0 to 7 (got ${mask})`);
  }

  const codewords = interleave(dataCodewordsFor(bytes, version, level), version, level);
  const base = functionPatterns(version);
  placeCodewords(base.modules, base.reserved, codewords);

  const build = (m) => {
    const modules = base.modules.map((r) => r.slice());
    const reserved = base.reserved.map((r) => r.slice());
    applyMask(modules, reserved, m);
    drawFormat(modules, reserved, formatBits(level, m));
    return modules;
  };

  let best = null;
  const candidates = mask === null || mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [mask];
  for (const m of candidates) {
    const modules = build(m);
    const score = candidates.length > 1 ? penaltyScore(modules) : 0;
    if (!best || score < best.score) best = { mask: m, modules, score };
  }
  return { version, ecc: level, mask: best.mask, size: base.size, modules: best.modules };
}

/** The QR matrix for `text`: matrix[y][x], true = dark, no quiet zone. */
export function qrMatrix(text, { ecc = 'M' } = {}) {
  return qrEncode(text, { ecc }).modules;
}

/** Only plain color values go into the SVG attributes. */
function safeColor(value, fallback) {
  const s = String(value ?? '').trim();
  return /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+|(rgb|rgba|hsl|hsla)\([0-9.,%\s]+\))$/.test(s) ? s : fallback;
}

/**
 * An SVG of the QR code: one <path> of crisp squares (one subpath per run of dark
 * modules in a row) on a light background, with a quiet zone of `margin` modules.
 * Pass light: 'none' (or null) for a transparent background.
 */
export function qrSvg(text, { margin = 4, dark = '#000', light = '#fff', ecc = 'M' } = {}) {
  const modules = qrMatrix(text, { ecc });
  const quiet = Math.max(0, Math.floor(Number(margin) || 0));
  const size = modules.length;
  const full = size + quiet * 2;
  const d = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y][x]) continue;
      let run = 1;
      while (x + run < size && modules[y][x + run]) run++;
      d.push(`M${x + quiet} ${y + quiet}h${run}v1h-${run}z`);
      x += run - 1;
    }
  }
  const fg = safeColor(dark, '#000');
  const bg = light === null || light === 'none' || light === 'transparent' ? null : safeColor(light, '#fff');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="QR code">` +
    (bg ? `<rect width="${full}" height="${full}" fill="${bg}"/>` : '') +
    `<path fill="${fg}" d="${d.join('')}"/>` +
    `</svg>`
  );
}

/**
 * The QR code as terminal text, two module rows per line with Unicode half blocks
 * and a quiet zone of `margin` modules on every side.
 *
 * color: true wraps each line in ANSI black-on-white, so it scans the same in dark
 * and light terminals. color: false uses plain characters drawn for a dark terminal
 * (the blocks are the LIGHT modules, so the code shows dark-on-light there).
 * The default is true when stdout is a terminal and NO_COLOR isn't set.
 */
export function qrTerminal(text, { ecc = 'M', margin = 2, color } = {}) {
  const modules = qrMatrix(text, { ecc });
  const quiet = Math.max(1, Math.floor(Number(margin) || 0));
  const size = modules.length;
  const full = size + quiet * 2;
  if (color === undefined) {
    const proc = globalThis.process;
    color = Boolean(proc && proc.stdout && proc.stdout.isTTY && !(proc.env && proc.env.NO_COLOR));
  }
  const dark = (x, y) => {
    const mx = x - quiet;
    const my = y - quiet;
    return mx >= 0 && my >= 0 && mx < size && my < size && modules[my][mx];
  };
  // With color, the drawn ink (foreground) is black: blocks are dark modules.
  // Without color, the ink is the terminal's light text color: blocks are light modules.
  const ink = color ? (x, y) => dark(x, y) : (x, y) => y < full && !dark(x, y);
  const lines = [];
  for (let y = 0; y < full; y += 2) {
    let line = '';
    for (let x = 0; x < full; x++) {
      const top = ink(x, y);
      const bottom = y + 1 < full ? ink(x, y + 1) : false;
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(color ? `\x1b[30;107m${line}\x1b[0m` : line);
  }
  return lines.join('\n');
}
