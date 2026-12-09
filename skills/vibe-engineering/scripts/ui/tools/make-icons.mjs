#!/usr/bin/env node
/**
 * Draws the Vibe Engineering logo mark and writes the dashboard's icons into
 * scripts/ui/public/icons/: logo.svg, favicon.svg, icon-192.png, icon-512.png,
 * apple-touch-icon.png and maskable-512.png.
 *
 *   node skills/vibe-engineering/scripts/ui/tools/make-icons.mjs [--out <folder>]
 *
 * The mark is our own: a green rounded-square badge with three stacked print layers
 * and a nozzle laying the top one. No dependencies: shapes are rasterized here with
 * supersampling and written with a small PNG encoder on node:zlib.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const GREEN = '#22C55E';
export const INK = '#0F1011';

/** The mark on a 64 x 64 grid, bottom shape first. */
// Edges sit on a 4-unit grid so the layers stay crisp at 16 px (4 units = 1 px).
export const MARK = [
  { type: 'rrect', x: 0, y: 0, w: 64, h: 64, r: 14, fill: GREEN },
  // Three print layers; the top one is still being printed.
  { type: 'rrect', x: 12, y: 48, w: 40, h: 8, r: 2.5, fill: INK },
  { type: 'rrect', x: 12, y: 36, w: 40, h: 8, r: 2.5, fill: INK },
  { type: 'rrect', x: 12, y: 24, w: 30, h: 8, r: 2.5, fill: INK },
  // The nozzle laying the top layer: a heater block over a cone that ends at the tip.
  { type: 'rrect', x: 31, y: 8, w: 18, h: 7, r: 2, fill: INK },
  { type: 'poly', points: [[34.5, 14], [45.5, 14], [42, 20], [38, 20]], fill: INK },
];

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

function inside(shape, px, py) {
  switch (shape.type) {
    case 'rrect': {
      const { x, y, w, h } = shape;
      if (px < x || py < y || px > x + w || py > y + h) return false;
      const r = Math.min(shape.r || 0, w / 2, h / 2);
      const dx = Math.max(x + r - px, 0, px - (x + w - r));
      const dy = Math.max(y + r - py, 0, py - (y + h - r));
      return dx * dx + dy * dy <= r * r;
    }
    case 'circle': {
      const dx = px - shape.cx;
      const dy = py - shape.cy;
      return dx * dx + dy * dy <= shape.r * shape.r;
    }
    case 'poly': {
      let hit = false;
      const p = shape.points;
      for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        const [xi, yi] = p[i];
        const [xj, yj] = p[j];
        if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) hit = !hit;
      }
      return hit;
    }
    default:
      throw new Error(`unknown shape ${shape.type}`);
  }
}

function bounds(shape) {
  switch (shape.type) {
    case 'rrect':
      return [shape.x, shape.y, shape.x + shape.w, shape.y + shape.h];
    case 'circle':
      return [shape.cx - shape.r, shape.cy - shape.r, shape.cx + shape.r, shape.cy + shape.r];
    case 'poly': {
      const xs = shape.points.map((p) => p[0]);
      const ys = shape.points.map((p) => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    default:
      throw new Error(`unknown shape ${shape.type}`);
  }
}

/** Moves and scales shapes: point -> point * scale + offset. */
export function place(shapes, scale, ox = 0, oy = 0) {
  return shapes.map((s) => {
    switch (s.type) {
      case 'rrect':
        return { ...s, x: s.x * scale + ox, y: s.y * scale + oy, w: s.w * scale, h: s.h * scale, r: (s.r || 0) * scale };
      case 'circle':
        return { ...s, cx: s.cx * scale + ox, cy: s.cy * scale + oy, r: s.r * scale };
      case 'poly':
        return { ...s, points: s.points.map(([x, y]) => [x * scale + ox, y * scale + oy]) };
      default:
        throw new Error(`unknown shape ${s.type}`);
    }
  });
}

function rgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

// ---------------------------------------------------------------------------
// Rasterizer
// ---------------------------------------------------------------------------

/**
 * Renders shapes (in pixel coordinates) to an RGBA buffer. Each pixel takes
 * samples x samples points; each point gets the color of the topmost shape that
 * covers it (or the background), so shared edges blend without seams.
 * background: '#RRGGBB' or null for transparent.
 */
export function rasterize(width, height, shapes, { background = null, samples = 8 } = {}) {
  const prepared = shapes.map((s) => ({ s, b: bounds(s), c: rgb(s.fill) })).reverse();
  const bg = background ? rgb(background) : null;
  const out = Buffer.alloc(width * height * 4);
  const n = samples * samples;
  for (let y = 0; y < height; y++) {
    const rowShapes = prepared.filter((p) => p.b[1] <= y + 1 && p.b[3] >= y);
    for (let x = 0; x < width; x++) {
      const here = rowShapes.filter((p) => p.b[0] <= x + 1 && p.b[2] >= x);
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy++) {
        const py = y + (sy + 0.5) / samples;
        for (let sx = 0; sx < samples; sx++) {
          const px = x + (sx + 0.5) / samples;
          let color = bg;
          for (const p of here) {
            if (inside(p.s, px, py)) {
              color = p.c;
              break;
            }
          }
          if (color) {
            r += color[0];
            g += color[1];
            b += color[2];
            a++;
          }
        }
      }
      const i = (y * width + x) * 4;
      if (a) {
        // Average of the covered samples (straight alpha), coverage as alpha.
        out[i] = Math.round(r / a);
        out[i + 1] = Math.round(g / a);
        out[i + 2] = Math.round(b / a);
        out[i + 3] = Math.round((a / n) * 255);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG writer
// ---------------------------------------------------------------------------

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(buf) {
  let c = -1;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Encodes 8-bit RGBA pixels as a PNG (each row gets the filter with the smallest sum). */
export function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const candidate = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null;
    let bestType = 0;
    let bestSum = Infinity;
    let best = null;
    for (let type = 0; type <= 4; type++) {
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? row[i - 4] : 0;
        const up = prev ? prev[i] : 0;
        const upLeft = prev && i >= 4 ? prev[i - 4] : 0;
        const pred = type === 0 ? 0 : type === 1 ? left : type === 2 ? up : type === 3 ? (left + up) >> 1 : paeth(left, up, upLeft);
        const v = (row[i] - pred) & 0xff;
        candidate[i] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) {
        bestSum = sum;
        bestType = type;
        best = Buffer.from(candidate);
      }
    }
    raw[y * (stride + 1)] = bestType;
    best.copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// SVG writer
// ---------------------------------------------------------------------------

const num = (v) => String(Math.round(v * 1000) / 1000);

export function shapeSvg(s) {
  switch (s.type) {
    case 'rrect':
      return `<rect x="${num(s.x)}" y="${num(s.y)}" width="${num(s.w)}" height="${num(s.h)}"${s.r ? ` rx="${num(s.r)}"` : ''} fill="${s.fill}"/>`;
    case 'circle':
      return `<circle cx="${num(s.cx)}" cy="${num(s.cy)}" r="${num(s.r)}" fill="${s.fill}"/>`;
    case 'poly':
      return `<polygon points="${s.points.map(([x, y]) => `${num(x)},${num(y)}`).join(' ')}" fill="${s.fill}"/>`;
    default:
      throw new Error(`unknown shape ${s.type}`);
  }
}

export function markSvg({ title = 'Vibe Engineering' } = {}) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="${title}">` +
    `<title>${title}</title>` +
    MARK.map(shapeSvg).join('') +
    `</svg>\n`
  );
}

// ---------------------------------------------------------------------------
// Icon set
// ---------------------------------------------------------------------------

/**
 * The mark centered on a square canvas. fraction = mark width / canvas width.
 * background null keeps the corners transparent.
 */
export function renderIcon(size, { fraction = 1, background = null, samples = 8 } = {}) {
  const markSize = size * fraction;
  const offset = (size - markSize) / 2;
  return rasterize(size, size, place(MARK, markSize / 64, offset, offset), { background, samples });
}

/** Mark width as a share of the canvas that keeps the badge inside the maskable safe circle (radius 40%). */
export function maskableFraction() {
  const badge = MARK[0];
  // Farthest point of the rounded square from its center, in mark units.
  const half = badge.w / 2;
  const reach = (half - badge.r) * Math.SQRT2 + badge.r;
  return Math.floor(((0.4 * 64) / reach) * 0.98 * 1000) / 1000;
}

export const ICONS = [
  { file: 'icon-192.png', size: 192, fraction: 1, background: null },
  { file: 'icon-512.png', size: 512, fraction: 1, background: null },
  // iOS fills transparency with black and rounds the corners itself, so this one is full-bleed.
  { file: 'apple-touch-icon.png', size: 180, fraction: 0.8, background: INK },
  // Launchers crop maskable icons to any shape; the badge stays inside the safe zone.
  { file: 'maskable-512.png', size: 512, fraction: maskableFraction(), background: INK },
];

export function writeIcons(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  const svg = markSvg();
  for (const name of ['logo.svg', 'favicon.svg']) {
    fs.writeFileSync(path.join(outDir, name), svg);
    written.push(name);
  }
  for (const icon of ICONS) {
    const pixels = renderIcon(icon.size, icon);
    fs.writeFileSync(path.join(outDir, icon.file), encodePng(icon.size, icon.size, pixels));
    written.push(icon.file);
  }
  return written;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--out');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const outDir = at >= 0 && args[at + 1] ? path.resolve(args[at + 1]) : path.join(here, '..', 'public', 'icons');
  const files = writeIcons(outDir);
  console.log(`Wrote ${files.length} icons to ${outDir}:\n  ${files.join('\n  ')}`);
}
