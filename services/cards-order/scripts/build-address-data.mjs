// Build the address rules the checkout uses, once, from Google's open address metadata
// (libaddressinput: https://chromium-i18n.appspot.com/ssl-address/data/<CC>, no key).
// Writes the same JSON to cards/address-data.json (the page) and src/address-data.json (the service).
// Nothing calls Google at run time. Re-run by hand when the data needs a refresh:
//   node scripts/build-address-data.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = [path.resolve(HERE, '../../../cards/address-data.json'), path.resolve(HERE, '../src/address-data.json')];
const BASE = 'https://chromium-i18n.appspot.com/ssl-address/data';

const CITY = { city: 'Town or city', district: 'District', post_town: 'Post town', suburb: 'Suburb' };
const STATE = {
  area: 'Area', county: 'County', department: 'Department', district: 'District', do_si: 'Province', emirate: 'Emirate',
  island: 'Island', oblast: 'Region', parish: 'Parish', prefecture: 'Prefecture', province: 'Province', state: 'State',
};
const ZIP = { postal: 'Postal code', zip: 'ZIP code', pin: 'PIN code', eircode: 'Eircode' };
const ascii = (s) => /^[\x20-\x7e]+$/.test(s || '');

async function get(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (r.ok) return r.json();
    } catch {}
    await new Promise((res) => setTimeout(res, 800));
  }
  throw new Error(`could not fetch ${url}`);
}

const defaults = await get(`${BASE}/ZZ`);
const codes = (await get(BASE)).countries.split('~');
const out = { source: `${BASE} (Google libaddressinput)`, built: new Date().toISOString().slice(0, 10), countries: {} };

async function one(code) {
  const d = await get(`${BASE}/${code}`);
  const fmt = d.fmt || defaults.fmt;
  const require = d.require || defaults.require;
  const order = [...fmt.matchAll(/%([CSZ])/g)].map((m) => ({ C: 'city', S: 'state', Z: 'zip' })[m[1]]);
  const fields = [...new Set(order)];
  const c = {
    f: fields,
    r: fields.filter((f) => require.includes({ city: 'C', state: 'S', zip: 'Z' }[f])),
    l: {},
  };
  if (fields.includes('city')) c.l.city = CITY[d.locality_name_type || defaults.locality_name_type] || 'Town or city';
  if (fields.includes('state')) c.l.state = STATE[d.state_name_type || defaults.state_name_type] || 'Region';
  if (fields.includes('zip')) {
    c.l.zip = ZIP[d.zip_name_type || defaults.zip_name_type] || 'Postal code';
    if (d.zip) c.z = d.zip;
    if (d.zipex) c.ze = d.zipex.split(',')[0];
  }
  if (fields.includes('state') && d.sub_keys) {
    const keys = d.sub_keys.split('~');
    const names = (d.sub_names || '').split('~');
    const lnames = (d.sub_lnames || '').split('~');
    const list = keys.map((k, i) => {
      const label = ascii(lnames[i]) ? lnames[i] : ascii(names[i]) ? names[i] : k;
      const value = ascii(k) ? k : label;
      return label === value ? [value] : [value, label];
    });
    // Only lists a buyer can read in Latin letters; others stay a free text field.
    if (list.every((x) => ascii(x[1] || x[0]))) c.s = list;
  }
  out.countries[code] = c;
}

const queue = [...codes];
await Promise.all(Array.from({ length: 6 }, async () => {
  while (queue.length) await one(queue.shift());
}));
out.countries = Object.fromEntries(Object.entries(out.countries).sort(([a], [b]) => a.localeCompare(b)));
const json = JSON.stringify(out);
for (const f of OUT) fs.writeFileSync(f, json + '\n');
const all = Object.values(out.countries);
console.log(`${all.length} countries, ${all.filter((c) => c.s).length} with sub-region lists, ${all.filter((c) => c.z).length} with postcode patterns, ${(json.length / 1024).toFixed(0)} KB`);
