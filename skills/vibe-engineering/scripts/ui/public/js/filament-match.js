/**
 * What the printer tools' "Auto" filament matching (bambu-printer-mcp's auto_match_ams) will do, so
 * the print dialog can pick trays itself when Auto would refuse the print. Same rule as the tools:
 * for each filament in order, the loaded trays with the same product code (`sku`, the tray_info_idx
 * such as GFA00) that no earlier filament took; an exact colour wins; with no colour asked for, or
 * just one candidate, that one; otherwise nothing matches.
 *
 * A file sliced from an STL asks for the slicer's default filament (Bambu PLA in green), so Auto
 * rarely matches it: the dialog then keeps what Auto would match, picks the closest trays for the
 * rest and says why.
 *
 *   autoMatch(filaments, trays) -> { known, ok, chosen, missing }
 *     filaments  [{id, type, color, sku}] in filament order (the plate's slice info)
 *     trays      [{abs, sku, color}] the loaded AMS trays
 *     known      false when the trays don't report product codes: no prediction, keep Auto
 *     ok         every filament has a tray Auto would use
 *     chosen     the tray (abs) Auto would use for each filament, or null where it has none
 *     missing    [{filament, reason}] the filaments Auto can't place, where reason is
 *                'no_sku'    the file doesn't say which Bambu filament it needs
 *                'not_loaded' no loaded tray holds that filament
 *                'taken'     the trays that hold it are needed by earlier filaments
 *                'colour'    several trays hold it, none in the colour asked for
 */

const rgb6 = (c) => {
  const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(String(c || '').trim());
  return m ? m[1].toLowerCase() : null;
};

export function autoMatch(filaments, trays) {
  const list = Array.isArray(filaments) ? filaments.filter(Boolean) : [];
  const loaded = Array.isArray(trays) ? trays.filter(Boolean) : [];
  if (!list.length || !loaded.length || loaded.every((t) => typeof t.sku !== 'string')) return { known: false, ok: true, chosen: [], missing: [] };
  const taken = new Set();
  const chosen = [];
  const missing = [];
  for (const f of list) {
    let reason = null;
    let pick;
    if (!f.sku) reason = 'no_sku';
    else {
      const all = loaded.filter((t) => t.sku === f.sku);
      const pool = all.filter((t) => !taken.has(t.abs));
      const want = rgb6(f.color);
      pick = want ? pool.find((t) => rgb6(t.color) === want) : undefined;
      if (!pick && (!want || pool.length === 1)) pick = pool[0];
      if (!pick) reason = !all.length ? 'not_loaded' : !pool.length ? 'taken' : 'colour';
    }
    if (pick) {
      taken.add(pick.abs);
      chosen.push(pick.abs);
    } else {
      chosen.push(null);
      missing.push({ filament: f, reason });
    }
  }
  return { known: true, ok: missing.length === 0, chosen, missing };
}

const colourWords = { '#FFFFFF': 'white', '#000000': 'black', '#00AE42': 'green' };

/** "green PLA (#00AE42)" for a filament, in words people use. */
function filamentWords(f) {
  const hex = typeof f?.color === 'string' ? f.color.toUpperCase() : null;
  const name = hex && colourWords[hex.slice(0, 7)];
  const type = f?.type || 'filament';
  return name ? `${name} ${type}` : hex ? `${type} (${hex.slice(0, 7)})` : type;
}

/**
 * The note the dialog shows when it picked trays because Auto would refuse: what is missing and why.
 * `count` is the number of filaments on the plate.
 */
export function pickedNote(missing, count) {
  if (!Array.isArray(missing) || !missing.length) return '';
  const label = (m) => {
    const words = filamentWords(m.filament);
    return count > 1 && m.filament.id != null ? `filament ${m.filament.id} (${words})` : words;
  };
  const parts = [];
  const of = (reason) => missing.filter((m) => m.reason === reason).map(label);
  const join = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);
  const notLoaded = of('not_loaded').concat(of('colour'));
  if (notLoaded.length) parts.push(`No AMS tray holds the exact ${join(notLoaded)} this file was sliced for.`);
  const taken = of('taken');
  if (taken.length) parts.push(`The trays with ${join(taken)} are already needed by another filament.`);
  const noSku = of('no_sku');
  if (noSku.length) parts.push(`This file doesn't say which Bambu filament ${noSku.length > 1 ? `${join(noSku)} need` : `${join(noSku)} needs`}.`);
  const all = missing.length === count;
  parts.push(all ? (count > 1 ? 'The closest trays are picked: check them before you start.' : 'The closest tray is picked: check it before you start.') : 'The others match exactly; the closest trays are picked for the rest. Check them before you start.');
  return parts.join(' ');
}
