/**
 * Original line icons for the dashboard, drawn on a 24 x 24 grid.
 *
 *   iconSvg(name, { size = 22, cls = '', title }) -> SVG markup string (trusted, no user text)
 *   icon(name, opts)                              -> SVGElement
 *   logoMark({ size = 28 })                       -> SVGElement, the inline fallback logo
 *   ICON_NAMES                                    -> every available name
 *
 * Icons inherit `currentColor`. Filled parts set fill="currentColor" themselves.
 */

const F = 'fill="currentColor" stroke="none"';

const PATHS = {
  play: `<path ${F} d="M8 5.7v12.6c0 .9 1 1.4 1.7.9l9.6-6.3c.6-.4.6-1.4 0-1.8L9.7 4.8C9 4.3 8 4.8 8 5.7z"/>`,
  pause: `<rect ${F} x="6.2" y="4.8" width="4.2" height="14.4" rx="1.3"/><rect ${F} x="13.6" y="4.8" width="4.2" height="14.4" rx="1.3"/>`,
  stop: `<rect ${F} x="5.5" y="5.5" width="13" height="13" rx="2.6"/>`,
  skip: `<path d="M4.5 14.5a7.5 7.5 0 0 1 14-3.7"/><path d="M19 6.5v4.6h-4.6"/><circle cx="6" cy="19" r="1.1" ${F}/><circle cx="12" cy="19" r="1.1" ${F}/><circle cx="18" cy="19" r="1.1" ${F}/>`,
  'chevron-right': `<path d="M9.5 5.5L16 12l-6.5 6.5"/>`,
  'chevron-left': `<path d="M14.5 5.5L8 12l6.5 6.5"/>`,
  'chevron-down': `<path d="M5.5 9.5L12 16l6.5-6.5"/>`,
  'chevron-up': `<path d="M5.5 14.5L12 8l6.5 6.5"/>`,
  back: `<path d="M15 4.5L7.5 12l7.5 7.5"/>`,
  caret: `<path ${F} d="M7.2 10.2h9.6c.5 0 .8.6.4 1l-4.8 4.6c-.2.2-.6.2-.8 0l-4.8-4.6c-.4-.4-.1-1 .4-1z"/>`,
  bell: `<path d="M6.5 16.5v-5a5.5 5.5 0 0 1 11 0v5l1.6 2H4.9z"/><path d="M10 20.6a2.1 2.1 0 0 0 4 0"/>`,
  info: `<circle cx="12" cy="12" r="8.8"/><path d="M12 11v5.6"/><circle cx="12" cy="7.7" r="1" ${F}/>`,
  camera: `<rect x="3" y="6.5" width="12.5" height="11" rx="2.6"/><path d="M15.5 10.4l5-2.9v9l-5-2.9"/>`,
  timelapse: `<rect x="3" y="6.5" width="12.5" height="11" rx="2.6"/><path d="M15.5 10.4l5-2.9v9l-5-2.9"/><circle cx="8.6" cy="12" r="2" ${F}/>`,
  video: `<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path ${F} d="M10 9.2v5.6c0 .5.5.7.9.5l4.3-2.8c.3-.2.3-.7 0-.9l-4.3-2.8c-.4-.3-.9 0-.9.4z"/>`,
  fullscreen: `<path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3"/>`,
  'fullscreen-exit': `<path d="M9 4v3a2 2 0 0 1-2 2H4M20 9h-3a2 2 0 0 1-2-2V4M15 20v-3a2 2 0 0 1 2-2h3M4 15h3a2 2 0 0 1 2 2v3"/>`,
  download: `<path d="M12 4v10.5"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M5 19.5h14"/>`,
  upload: `<path d="M12 15.5V4.5"/><path d="M7.5 9L12 4.5 16.5 9"/><path d="M4.5 15v2.8c0 .9.8 1.7 1.7 1.7h11.6c.9 0 1.7-.8 1.7-1.7V15"/>`,
  snapshot: `<path d="M4 8.6A2.6 2.6 0 0 1 6.6 6h1.6l1.5-2h4.6l1.5 2h1.6A2.6 2.6 0 0 1 20 8.6v7.8a2.6 2.6 0 0 1-2.6 2.6H6.6A2.6 2.6 0 0 1 4 16.4z"/><circle cx="12" cy="12.4" r="3.4"/>`,
  bulb: `<path d="M9.2 17.2h5.6"/><path d="M10.2 20.4h3.6"/><path d="M8.6 14.3a5.8 5.8 0 1 1 6.8 0c-.6.5-.9 1.1-.9 1.9v1H9.5v-1c0-.8-.3-1.4-.9-1.9z"/>`,
  gauge: `<path d="M4.6 17.5a8.4 8.4 0 1 1 14.8 0"/><path d="M12 13.6l4.2-4.4"/><circle cx="12" cy="13.8" r="1.4" ${F}/>`,
  fan: `<circle cx="12" cy="12" r="1.7"/><path d="M12 10.3c-.6-2.7.1-5.8 2.7-6.1 2.3-.3 3.1 2.6.9 4.2-1.1.8-2.3 1.4-3.6 1.9z"/><path transform="rotate(120 12 12)" d="M12 10.3c-.6-2.7.1-5.8 2.7-6.1 2.3-.3 3.1 2.6.9 4.2-1.1.8-2.3 1.4-3.6 1.9z"/><path transform="rotate(240 12 12)" d="M12 10.3c-.6-2.7.1-5.8 2.7-6.1 2.3-.3 3.1 2.6.9 4.2-1.1.8-2.3 1.4-3.6 1.9z"/>`,
  thermometer: `<path d="M10 14.4V5.2a2 2 0 0 1 4 0v9.2a4 4 0 1 1-4 0z"/><path d="M12 9.5v7"/>`,
  nozzle: `<rect x="7" y="3.5" width="10" height="5.5" rx="1.2"/><path d="M8.5 9h7v4h-7z"/><path d="M10 13h4l-1.2 3.6h-1.6z"/><path d="M9 19.6c.6-.5 1.2-.5 1.8 0s1.2.5 1.8 0 1.2-.5 1.8 0"/>`,
  bed: `<path d="M3.5 18.5h17"/><path d="M8 15.2c-1-1.1-1-2.2 0-3.3s1-2.2 0-3.3"/><path d="M12 15.2c-1-1.1-1-2.2 0-3.3s1-2.2 0-3.3"/><path d="M16 15.2c-1-1.1-1-2.2 0-3.3s1-2.2 0-3.3"/>`,
  chamber: `<rect x="4" y="3.5" width="16" height="17" rx="2.8"/><path d="M9 16.4c-.8-.9-.8-1.9 0-2.8s.8-1.9 0-2.8"/><path d="M12 16.4c-.8-.9-.8-1.9 0-2.8s.8-1.9 0-2.8"/><path d="M15 16.4c-.8-.9-.8-1.9 0-2.8s.8-1.9 0-2.8"/><path d="M4 7.2h16"/>`,
  motion: `<path d="M12 3.5v17M3.5 12h17"/><path d="M9.3 6.2L12 3.5l2.7 2.7M9.3 17.8l2.7 2.7 2.7-2.7M6.2 9.3L3.5 12l2.7 2.7M17.8 9.3l2.7 2.7-2.7 2.7"/>`,
  spool: `<ellipse cx="8" cy="12" rx="3" ry="7.5"/><path d="M8 4.5h8M8 19.5h8"/><ellipse cx="16" cy="12" rx="3" ry="7.5"/><ellipse cx="16" cy="12" rx="1" ry="2.3"/>`,
  drop: `<path d="M12 3.6c2.9 3.4 5.8 6.8 5.8 10.3a5.8 5.8 0 0 1-11.6 0c0-3.5 2.9-6.9 5.8-10.3z"/>`,
  sun: `<circle cx="12" cy="12" r="3.5"/><path d="M12 3.2v2M12 18.8v2M3.2 12h2M18.8 12h2M5.8 5.8l1.4 1.4M16.8 16.8l1.4 1.4M5.8 18.2l1.4-1.4M16.8 7.2l1.4-1.4"/>`,
  queue: `<rect x="4.2" y="3.5" width="15.6" height="17" rx="3"/><path d="M8 8.6h8M8 12.4h8M8 16.2h5"/>`,
  history: `<path d="M4.6 12a7.4 7.4 0 1 0 2.2-5.3"/><path d="M4.2 4.4v3.8H8"/><path d="M12 8v4.3l2.9 1.8"/>`,
  cube: `<path d="M12 3.2l7.8 4.4v8.8L12 20.8l-7.8-4.4V7.6z"/><path d="M4.2 7.6L12 12l7.8-4.4"/><path d="M12 12v8.8"/>`,
  files: `<path d="M3.5 7.6A2.6 2.6 0 0 1 6.1 5h3.4l2 2.2h6.4a2.6 2.6 0 0 1 2.6 2.6v7.6a2.6 2.6 0 0 1-2.6 2.6H6.1a2.6 2.6 0 0 1-2.6-2.6z"/>`,
  user: `<circle cx="12" cy="8.2" r="3.8"/><path d="M4.6 20c.8-3.7 3.8-5.9 7.4-5.9s6.6 2.2 7.4 5.9"/>`,
  settings: `<path d="M4 7.5h9.5M18.5 7.5H20M4 16.5h2.5M11.5 16.5H20"/><circle cx="16" cy="7.5" r="2.3"/><circle cx="9" cy="16.5" r="2.3"/>`,
  phone: `<rect x="6.8" y="2.8" width="10.4" height="18.4" rx="2.6"/><path d="M10.8 18h2.4"/>`,
  qr: `<rect x="4" y="4" width="6" height="6" rx="1.2"/><rect x="14" y="4" width="6" height="6" rx="1.2"/><rect x="4" y="14" width="6" height="6" rx="1.2"/><path d="M14 14h2.2v2.2H14zM17.8 17.8H20V20h-2.2zM14 19.6V20M19.6 14H20"/>`,
  check: `<path d="M5 12.6l4.4 4.4L19 7.4"/>`,
  close: `<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>`,
  more: `<circle cx="6" cy="12" r="1.5" ${F}/><circle cx="12" cy="12" r="1.5" ${F}/><circle cx="18" cy="12" r="1.5" ${F}/>`,
  'more-v': `<circle cx="12" cy="6" r="1.5" ${F}/><circle cx="12" cy="12" r="1.5" ${F}/><circle cx="12" cy="18" r="1.5" ${F}/>`,
  edit: `<path d="M4.5 19.5l.9-4.2L15.6 5.1a2 2 0 0 1 2.9 0l.4.4a2 2 0 0 1 0 2.9L8.7 18.6z"/><path d="M13.6 7.1l3.3 3.3"/>`,
  trash: `<path d="M4.5 7h15"/><path d="M9.5 7V5.2c0-.4.3-.7.7-.7h3.6c.4 0 .7.3.7.7V7"/><path d="M6.4 7l.9 12.1c.1.8.7 1.4 1.5 1.4h6.4c.8 0 1.4-.6 1.5-1.4L17.6 7"/><path d="M10 11v5.5M14 11v5.5"/>`,
  clock: `<circle cx="12" cy="12" r="8.6"/><path d="M12 7.4V12l3 1.9"/>`,
  weight: `<circle cx="12" cy="12" r="8.4"/><circle cx="12" cy="12" r="3.2"/>`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  printer: `<rect x="4" y="3.4" width="16" height="17.2" rx="2.6"/><path d="M4 7.6h16"/><path d="M8.4 10.6h7.2l-1.4 2.6H9.8z"/><path d="M12 13.2v1.6"/><path d="M7.5 17.2h9"/>`,
  ams: `<rect x="3" y="6" width="18" height="12" rx="2.6"/><path d="M7.4 9.2v5.6M10.5 9.2v5.6M13.5 9.2v5.6M16.6 9.2v5.6"/>`,
  warning: `<path d="M10.3 4.6L3.2 17.3A2 2 0 0 0 5 20.2h14a2 2 0 0 0 1.8-2.9L13.7 4.6a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.6"/><circle cx="12" cy="17" r="1" ${F}/>`,
  wifi: `<path d="M3.5 9.4a12.4 12.4 0 0 1 17 0"/><path d="M6.6 12.7a8 8 0 0 1 10.8 0"/><path d="M9.6 15.9a3.6 3.6 0 0 1 4.8 0"/><circle cx="12" cy="19" r="1.1" ${F}/>`,
  refresh: `<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.8 4.4v4.2h-4.2"/>`,
  power: `<path d="M12 3.6v7.6"/><path d="M7.1 6.6a7.2 7.2 0 1 0 9.8 0"/>`,
  layers: `<path d="M12 4l8.5 4.3L12 12.6 3.5 8.3z"/><path d="M3.5 12.2L12 16.5l8.5-4.3"/><path d="M3.5 16L12 20.3l8.5-4.3"/>`,
  calendar: `<rect x="4" y="5" width="16" height="15" rx="2.6"/><path d="M4 9.6h16M8.5 3.4v3.2M15.5 3.4v3.2"/>`,
  'arrow-up': `<path d="M12 19V5.5"/><path d="M6.5 11L12 5.5l5.5 5.5"/>`,
  'arrow-down': `<path d="M12 5v13.5"/><path d="M6.5 13l5.5 5.5 5.5-5.5"/>`,
  link: `<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>`,
  copy: `<rect x="8.5" y="8.5" width="11" height="11" rx="2.4"/><path d="M15.5 8.5V6.9a2.4 2.4 0 0 0-2.4-2.4H6.9a2.4 2.4 0 0 0-2.4 2.4v6.2a2.4 2.4 0 0 0 2.4 2.4h1.6"/>`,
  plate: `<path d="M3.5 15.5l3-6h11l3 6z"/><path d="M3.5 15.5v1.5h17v-1.5"/>`,
  lock: `<rect x="5" y="10.5" width="14" height="10" rx="2.4"/><path d="M8.3 10.5V8a3.7 3.7 0 0 1 7.4 0v2.5"/>`,
  external: `<path d="M13.5 4.5h6v6"/><path d="M19.5 4.5L11 13"/><path d="M17.5 13.8v3.6a2.1 2.1 0 0 1-2.1 2.1H6.6a2.1 2.1 0 0 1-2.1-2.1V8.6a2.1 2.1 0 0 1 2.1-2.1h3.6"/>`,
  filter: `<path d="M4 5.5h16l-6.2 7.3v5.4l-3.6 1.8v-7.2z"/>`,
  grid: `<rect x="4" y="4" width="6.6" height="6.6" rx="1.6"/><rect x="13.4" y="4" width="6.6" height="6.6" rx="1.6"/><rect x="4" y="13.4" width="6.6" height="6.6" rx="1.6"/><rect x="13.4" y="13.4" width="6.6" height="6.6" rx="1.6"/>`,
  sparkle: `<path d="M12 4l1.8 4.6L18.5 10.5l-4.7 1.9L12 17l-1.8-4.6-4.7-1.9 4.7-1.9z"/>`,
};

export const ICON_NAMES = Object.keys(PATHS);

/** Markup for one icon. Unknown names draw an empty box so a typo is visible but harmless. */
export function iconSvg(name, { size = 22, cls = '', title = '', stroke = 1.8 } = {}) {
  const body = PATHS[name] || '<rect x="5" y="5" width="14" height="14" rx="3"/>';
  const label = title ? `<title>${String(title).replace(/[<>&"]/g, '')}</title>` : '';
  const aria = title ? 'role="img"' : 'aria-hidden="true"';
  return `<svg class="icon icon-${name}${cls ? ' ' + cls : ''}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" ${aria} focusable="false">${label}${body}</svg>`;
}

function parse(markup) {
  const t = document.createElement('template');
  t.innerHTML = markup.trim();
  return t.content.firstElementChild;
}

/** One icon as an element, ready to append. */
export function icon(name, opts) {
  return parse(iconSvg(name, opts));
}

/**
 * The inline logo used when /icons/logo.svg is missing: a rounded green tile
 * with three stacked print layers forming a "V".
 */
export function logoMarkSvg({ size = 28 } = {}) {
  return `<svg class="logo-mark" width="${size}" height="${size}" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
    <rect width="32" height="32" rx="8" fill="var(--accent)"/>
    <path d="M8 9.5h16" stroke="var(--on-accent)" stroke-width="3" stroke-linecap="round"/>
    <path d="M10.6 15.5h10.8" stroke="var(--on-accent)" stroke-width="3" stroke-linecap="round"/>
    <path d="M13.4 21.5h5.2" stroke="var(--on-accent)" stroke-width="3" stroke-linecap="round"/>
  </svg>`;
}

export function logoMark(opts) {
  return parse(logoMarkSvg(opts));
}
