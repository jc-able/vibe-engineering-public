/**
 * Original illustrations: a generic enclosed printer, a generic toolhead and a filament spool.
 * Colours come from CSS classes (art-*) so both themes work. Every function returns markup
 * built only from numbers and our own constants (no user text), turned into an element.
 */

let uid = 0;
const nextId = (p) => `${p}${++uid}`;

function parse(markup) {
  const t = document.createElement('template');
  t.innerHTML = markup.trim();
  return t.content.firstElementChild;
}

const safeColor = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : null);

/** Relative luminance 0..1 of '#RRGGBB'. */
export function luminance(hex) {
  const c = safeColor(hex);
  if (!c) return 0.3;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Enclosed printer seen from the front-left: body, glass door, top screen, gantry,
 * toolhead, build plate and a part on the plate tinted with the active filament colour.
 */
export function printerArt({ partColor = null, printing = false, lightOn = true } = {}) {
  const g = nextId('pa');
  const part = safeColor(partColor) || '#8B9097';
  return parse(`<svg class="printer-art${lightOn ? ' light-on' : ''}" viewBox="0 0 240 230" role="img" aria-label="Printer">
    <defs>
      <linearGradient id="${g}b" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" class="art-body-hi"/><stop offset="1" class="art-body-lo"/>
      </linearGradient>
      <linearGradient id="${g}s" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" class="art-side-hi"/><stop offset="1" class="art-side-lo"/>
      </linearGradient>
      <linearGradient id="${g}g" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" class="art-glass-hi"/><stop offset="1" class="art-glass-lo"/>
      </linearGradient>
      <radialGradient id="${g}l" cx="0.5" cy="0.1" r="0.9">
        <stop offset="0" class="art-lamp"/><stop offset="1" class="art-lamp-off"/>
      </radialGradient>
    </defs>
    <ellipse cx="122" cy="214" rx="96" ry="8" class="art-shadow"/>
    <!-- right side panel in perspective -->
    <path d="M178 40 L206 48 L206 200 L178 208 Z" fill="url(#${g}s)"/>
    <path d="M186 64 v34 M192 66 v30 M198 68 v26" class="art-vent"/>
    <!-- front body -->
    <rect x="34" y="36" width="146" height="174" rx="9" fill="url(#${g}b)"/>
    <rect x="34" y="36" width="146" height="14" rx="7" class="art-lid"/>
    <!-- door glass -->
    <rect x="46" y="58" width="122" height="134" rx="5" fill="url(#${g}g)" class="art-door"/>
    <rect x="46" y="58" width="122" height="134" rx="5" fill="url(#${g}l)" class="art-lamp-glow"/>
    <!-- gantry and toolhead -->
    <rect x="52" y="${printing ? 92 : 84}" width="110" height="4" rx="2" class="art-rail"/>
    <g transform="translate(${printing ? 98 : 90} ${printing ? 82 : 74})">
      <rect x="0" y="0" width="22" height="20" rx="3" class="art-head"/>
      <rect x="4" y="4" width="14" height="5" rx="1.5" class="art-head-hi"/>
      <path d="M8 20 h6 l-1.5 4 h-3 z" class="art-nozzle-tip"/>
    </g>
    <!-- part on the plate -->
    <path d="M96 160 h30 v-${printing ? 16 : 22} a4 4 0 0 0 -4 -4 h-22 a4 4 0 0 0 -4 4 z" fill="${part}" class="art-part"/>
    <path d="M96 160 h30" stroke="rgba(0,0,0,.25)" stroke-width="1"/>
    <!-- build plate -->
    <path d="M62 160 h90 l8 8 h-106 z" class="art-plate"/>
    <rect x="54" y="168" width="106" height="4" rx="1.5" class="art-plate-edge"/>
    <!-- door reflection and handle -->
    <path d="M58 60 L96 60 L60 150 L48 150 L48 70 Z" class="art-reflect"/>
    <rect x="160" y="112" width="3" height="26" rx="1.5" class="art-handle"/>
    <!-- top screen -->
    <g transform="translate(52 22) rotate(-8)">
      <rect x="0" y="0" width="38" height="22" rx="3" class="art-screen-frame"/>
      <rect x="3" y="3" width="32" height="16" rx="1.5" class="art-screen"/>
      <rect x="6" y="6" width="12" height="2.5" rx="1" class="art-screen-ui"/>
      <rect x="6" y="11" width="20" height="2" rx="1" class="art-screen-ui dim"/>
    </g>
    <!-- feet -->
    <rect x="44" y="208" width="18" height="5" rx="2" class="art-foot"/>
    <rect x="152" y="208" width="18" height="5" rx="2" class="art-foot"/>
  </svg>`);
}

/** A generic toolhead: body, round fan grille, filament inlets and one or two nozzles. */
export function extruderArt({ dual = true } = {}) {
  const g = nextId('ea');
  const nozzles = dual
    ? `<path d="M40 128 h10 l-2 9 h-6 z" class="art-nozzle"/><path d="M62 128 h10 l-2 9 h-6 z" class="art-nozzle"/>`
    : `<path d="M51 128 h10 l-2 9 h-6 z" class="art-nozzle"/>`;
  const tubes = dual
    ? `<path d="M48 4 V34" class="art-tube"/><path d="M64 4 V34" class="art-tube"/>`
    : `<path d="M56 4 V34" class="art-tube"/>`;
  return parse(`<svg class="extruder-art" viewBox="0 0 112 142" role="img" aria-label="Toolhead">
    <defs>
      <linearGradient id="${g}b" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" class="art-body-hi"/><stop offset="1" class="art-body-lo"/>
      </linearGradient>
    </defs>
    ${tubes}
    <rect x="34" y="28" width="44" height="18" rx="4" class="art-head-top"/>
    <rect x="22" y="42" width="68" height="86" rx="12" fill="url(#${g}b)"/>
    <rect x="22" y="42" width="68" height="86" rx="12" class="art-outline"/>
    <rect x="30" y="50" width="26" height="5" rx="2.5" class="art-head-hi"/>
    <circle cx="56" cy="92" r="24" class="art-fan-ring"/>
    <circle cx="56" cy="92" r="18" class="art-fan"/>
    <g class="art-fan-blades">
      <path d="M56 92 c-2 -9 2 -15 8 -15 c4 1 3 7 -2 10 z"/>
      <path d="M56 92 c-2 -9 2 -15 8 -15 c4 1 3 7 -2 10 z" transform="rotate(90 56 92)"/>
      <path d="M56 92 c-2 -9 2 -15 8 -15 c4 1 3 7 -2 10 z" transform="rotate(180 56 92)"/>
      <path d="M56 92 c-2 -9 2 -15 8 -15 c4 1 3 7 -2 10 z" transform="rotate(270 56 92)"/>
    </g>
    <circle cx="56" cy="92" r="4" class="art-fan-hub"/>
    <rect x="86" y="70" width="10" height="26" rx="3" class="art-head-side"/>
    ${nozzles}
  </svg>`);
}

/**
 * Spool seen from the side: back flange, filament body tinted with the tray colour,
 * front flange with its hub. `label` is a short slot id such as "A3" (letters and digits only).
 */
export function spoolArt({ color = null, empty = false, label = '', active = false } = {}) {
  const g = nextId('sp');
  const c = empty ? null : safeColor(color) || '#7A7F86';
  const text = String(label).replace(/[^A-Za-z0-9-]/g, '').slice(0, 6);
  const light = c ? luminance(c) > 0.45 : false;
  const body = c
    ? `<rect x="22" y="14" width="40" height="86" fill="${c}"/>
       <rect x="22" y="14" width="40" height="86" fill="url(#${g}sh)"/>`
    : `<rect x="22" y="14" width="40" height="86" class="art-spool-empty"/>`;
  return parse(`<svg class="spool-art${empty ? ' empty' : ''}${active ? ' active' : ''}" viewBox="0 0 84 114" aria-hidden="true">
    <defs>
      <linearGradient id="${g}sh" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#000" stop-opacity=".28"/>
        <stop offset=".35" stop-color="#fff" stop-opacity=".22"/>
        <stop offset=".7" stop-color="#000" stop-opacity="0"/>
        <stop offset="1" stop-color="#000" stop-opacity=".3"/>
      </linearGradient>
    </defs>
    <ellipse cx="22" cy="57" rx="16" ry="47" class="art-flange-back"/>
    ${body}
    <ellipse cx="62" cy="57" rx="16" ry="47" class="art-flange"/>
    <ellipse cx="62" cy="57" rx="4.5" ry="12" class="art-hub"/>
    <text x="34" y="62" text-anchor="middle" class="art-spool-label${light ? ' on-light' : ''}">${text}</text>
  </svg>`);
}
