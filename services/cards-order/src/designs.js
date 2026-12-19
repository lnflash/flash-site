// The card designs on sale: one data file (designs.json), read at start and again on SIGHUP.
// The price of a card always comes from here. Nothing a buyer's page sends can set it.
//
//   { "defaultDesign": "<id>", "designs": [ { id, name, image, imageWebp?, priceCents, available } ] }
//
// A bad file stops the service at start, and on a reload leaves the catalog as it was.
import fs from 'node:fs';

export const DESIGN_ID_RE = /^[a-z0-9-]{1,40}$/;
export const MAX_DESIGNS = 50;
// A price outside these is far more likely dollars typed where cents belong (10 for $10.00), or a slip
// of a few zeros, than a real price. Either would charge buyers the wrong amount, so the file is refused.
export const MIN_PRICE_CENTS = 100;
export const MAX_PRICE_CENTS = 100_000;

const KEYS = new Set(['id', 'name', 'image', 'imageWebp', 'priceCents', 'available']);
// A path on this site under /assets/: plain characters only, no "..", no "//", no query, no other host.
function assetPath(v, ext) {
  return typeof v === 'string' && v.length <= 200 && /^\/assets\/[A-Za-z0-9._\/-]+$/.test(v)
    && !v.includes('//') && !v.split('/').some((s) => s === '..' || s === '.') && ext.test(v);
}

// Returns a frozen { designs, defaultDesign, byId } or throws an Error that names the fault.
export function validateCatalog(raw, where = 'designs.json') {
  const bad = (msg) => { throw new Error(`${where}: ${msg}`); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('must be an object with "defaultDesign" and "designs"');
  for (const k of Object.keys(raw)) if (k !== 'defaultDesign' && k !== 'designs') bad(`unknown key "${k}"`);
  if (!Array.isArray(raw.designs) || raw.designs.length < 1) bad('"designs" must be a list with at least one design');
  if (raw.designs.length > MAX_DESIGNS) bad(`"designs" holds more than ${MAX_DESIGNS} designs`);
  const byId = new Map();
  const designs = raw.designs.map((d, i) => {
    const at = `design ${i + 1}`;
    if (!d || typeof d !== 'object' || Array.isArray(d)) bad(`${at} must be an object`);
    if (typeof d.id !== 'string' || !DESIGN_ID_RE.test(d.id)) bad(`${at}: "id" must be 1 to 40 of a-z, 0-9 and -`);
    const me = `design "${d.id}"`;
    for (const k of Object.keys(d)) if (!KEYS.has(k)) bad(`${me}: unknown key "${k}"`);
    if (byId.has(d.id)) bad(`${me} is listed twice`);
    if (typeof d.name !== 'string' || d.name.trim() !== d.name || d.name.length < 1 || d.name.length > 60 || /[\u0000-\u001f\u007f<>]/.test(d.name)) {
      bad(`${me}: "name" must be 1 to 60 plain characters`);
    }
    if (!assetPath(d.image, /\.jpg$/)) bad(`${me}: "image" must be a .jpg path on this site under /assets/`);
    if (d.imageWebp !== undefined && !assetPath(d.imageWebp, /\.webp$/)) bad(`${me}: "imageWebp" must be a .webp path on this site under /assets/`);
    if (!Number.isInteger(d.priceCents) || d.priceCents <= 0) bad(`${me}: "priceCents" must be a whole number of cents, more than 0 (1000 is $10.00)`);
    if (d.priceCents < MIN_PRICE_CENTS || d.priceCents > MAX_PRICE_CENTS) {
      bad(`${me}: "priceCents" is ${d.priceCents}, outside ${MIN_PRICE_CENTS} to ${MAX_PRICE_CENTS}. It is in cents: 1000 is $10.00`);
    }
    if (typeof d.available !== 'boolean') bad(`${me}: "available" must be true or false`);
    const design = Object.freeze({
      id: d.id, name: d.name, image: d.image, ...(d.imageWebp ? { imageWebp: d.imageWebp } : {}), priceCents: d.priceCents, available: d.available,
    });
    byId.set(design.id, design);
    return design;
  });
  if (typeof raw.defaultDesign !== 'string' || !byId.has(raw.defaultDesign)) bad('"defaultDesign" must be the id of a design in the list');
  if (!byId.get(raw.defaultDesign).available) bad(`"defaultDesign" ("${raw.defaultDesign}") must be available`);
  return Object.freeze({ designs: Object.freeze(designs), defaultDesign: raw.defaultDesign, byId });
}

export function loadCatalog(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`${file}: cannot be read (${e.code || e.message})`); }
  let raw;
  try { raw = JSON.parse(text); } catch (e) { throw new Error(`${file}: is not valid JSON (${e.message})`); }
  return validateCatalog(raw, file);
}

// The catalog in force. A cfg built without one (older tests, tools) sells one design at cfg.cardPriceCents.
export function catalogOf(cfg) {
  if (cfg.catalog) return cfg.catalog;
  // Never a price that is not a whole, positive number of cents: that would reach an invoice.
  if (!Number.isInteger(cfg.cardPriceCents) || cfg.cardPriceCents <= 0) throw new Error('No card designs and no card price are configured');
  const one = Object.freeze({ id: 'default', name: 'eCash Card', image: '', priceCents: cfg.cardPriceCents, available: true });
  return { designs: [one], defaultDesign: one.id, byId: new Map([[one.id, one]]) };
}
export function defaultDesign(cfg) {
  const c = catalogOf(cfg);
  return c.byId.get(c.defaultDesign);
}

// The design a buyer's request names: nothing given is the default; anything else must be the id of a
// design on sale. Returns { design } or { error }.
export function readDesign(v, cfg) {
  const c = catalogOf(cfg);
  if (v === undefined || v === null || v === '') return { design: c.byId.get(c.defaultDesign) };
  const d = typeof v === 'string' && DESIGN_ID_RE.test(v) ? c.byId.get(v) : undefined;
  if (!d) return { error: 'Choose a card design from the list.' };
  if (!d.available) return { error: 'This card design is not available right now. Choose another.' };
  return { design: d };
}

// What the page gets in GET /config.
export function publicCatalog(cfg) {
  const c = catalogOf(cfg);
  return { designs: c.designs.map((d) => ({ ...d })), defaultDesign: c.defaultDesign };
}

// The design of an order. One placed before designs existed has none written on it: it is the one card
// sold then, whatever the default is today, so a later change of default never relabels what to pack.
// Its price stays the one written on the order (totals.cardPriceCents).
export const FIRST_DESIGN = Object.freeze({ id: 'hummingbird', name: 'Hummingbird' });
export function orderDesign(o) {
  return o.design?.id ? { id: o.design.id, name: o.design.name } : { ...FIRST_DESIGN };
}
