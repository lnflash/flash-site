// Address suggestions while the buyer types the street, from Photon (komoot's free search over OpenStreetMap
// data, no key). The buyer's browser only ever talks to this service. Only answers for the chosen country are
// kept, and each is mapped to the page's own fields with the same per-country rules the order uses.
// Every failure (bad answer, timeout, cap) gives an empty list, so the page just shows nothing.
// Caps count real source calls only (cached answers cost nothing): ADDRESS_SUGGEST_PER_IP_HOUR per IP, and
// ADDRESS_SUGGEST_DAILY_CAP per UTC day for the whole service, both in memory.
// The query text and the addresses are never logged.
import { addressRules, countryName, fold, isAllowedCountry, regionValue } from './countries.js';
import { InputError } from './orders.js';

const HOUR_MS = 3600_000;
const CACHE_MS = 10 * 60_000;
const CACHE_MAX = 500;
const MAX_OUT = 5;
const ASK = 10;
export const USER_AGENT = 'getflash.io-cards-order/1.0 (eCash Card order page; +https://getflash.io/cards)';

// ADDRESS_SUGGEST_URL=mock answers from these, in Photon's shape, without any network.
const MOCK = [
  { countrycode: 'US', housenumber: '1600', street: 'Pennsylvania Avenue Northwest', city: 'Washington', state: 'District of Columbia', postcode: '20500' },
  { countrycode: 'US', housenumber: '215', street: 'Clayton Street', city: 'San Francisco', state: 'California', postcode: '94117' },
  { countrycode: 'JM', name: 'Hope Road', city: 'Kingston', county: 'Saint Andrew', osm_key: 'highway' },
  { countrycode: 'JM', name: 'Hope Boulevard', city: 'Kingston', county: 'Saint Andrew', osm_key: 'highway' },
  { countrycode: 'GB', housenumber: '10', street: 'Downing Street', city: 'London', postcode: 'SW1A 2AA' },
];

const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);

// The region list value for a name from the map: "Saint Andrew" and "Saint Andrew Parish" find "St. Andrew".
function regionFor(code, name) {
  const n = clean(name);
  if (!n) return null;
  for (const v of [n, n.replace(/^saint\b/i, 'St'), n.replace(/\s+parish$/i, ''), n.replace(/^saint\b/i, 'St').replace(/\s+parish$/i, '')]) {
    const hit = regionValue(code, v);
    if (hit) return hit;
  }
  return null;
}

// One Photon result -> the page's fields for that country, or null when it has no street.
export function mapResult(code, p, q = '') {
  const r = addressRules(code);
  const road = clean(p.street || p.name);
  if (!road) return null;
  let num = clean(p.housenumber).slice(0, 12);
  if (!num) {
    // Keep a house number the buyer typed when the map has none.
    const m = String(q).match(/^\s*(\d+[a-z]?(?:[-/]\d+[a-z]?)?)\s+\S/i);
    if (m && !fold(road).startsWith(fold(m[1]))) num = m[1];
  }
  const street1 = (num ? `${num} ${road}` : road).slice(0, 100);
  const city = r.city === 'hidden' ? '' : clean(p.city || p.town || p.village || p.locality || p.district).slice(0, 60);
  let state = '';
  if (r.region !== 'hidden') {
    if (r.regions) state = [p.state, p.county, p.district].map((x) => regionFor(code, x)).find(Boolean) || '';
    else state = clean(p.state || p.county).slice(0, 60);
  }
  let zip = r.postcode === 'hidden' ? '' : clean(p.postcode).slice(0, 20);
  if (zip && r.postcodePattern && !new RegExp(r.postcodePattern, 'i').test(zip)) zip = '';
  const label = [street1, city, state, zip].filter(Boolean).join(', ');
  return { label, street1, city, state, zip };
}

export function createAddressSuggest({ cfg, fetch: fetchFn = globalThis.fetch, log = () => {}, now = () => Date.now() }) {
  const s = cfg.addressSuggest;
  const cache = new Map();
  const perIp = new Map();
  const today = () => new Date(now()).toISOString().slice(0, 10);
  let day = { day: today(), count: 0, capLogged: false };

  function take(ip) {
    const d = today();
    if (day.day !== d) day = { day: d, count: 0, capLogged: false };
    if (day.count >= s.dailyCap) {
      if (!day.capLogged) { day.capLogged = true; log('address suggest daily cap reached', { count: day.count, cap: s.dailyCap }); }
      return false;
    }
    const t = now();
    let h = perIp.get(ip);
    if (!h || t - h.start >= HOUR_MS) { h = { n: 0, start: t, capLogged: false }; perIp.set(ip, h); }
    if (h.n >= s.perIpHour) {
      if (!h.capLogged) { h.capLogged = true; log('address suggest hourly cap reached for one IP', { count: h.n, cap: s.perIpHour }); }
      return false;
    }
    h.n += 1;
    day.count += 1;
    if (perIp.size > 10_000) for (const [k, v] of perIp) if (t - v.start >= HOUR_MS) perIp.delete(k);
    if (perIp.size > 20_000) perIp.clear(); // the daily cap still holds
    return true;
  }

  async function fromSource(code, q) {
    if (s.url === 'mock') return MOCK;
    const u = new URL(s.url);
    u.searchParams.set('q', `${q}, ${countryName(code)}`);
    u.searchParams.set('limit', String(ASK));
    u.searchParams.set('lang', 'en');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), s.timeoutMs);
    try {
      const res = await fetchFn(u.toString(), { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: ac.signal });
      if (!res.ok) throw new Error(`source answered ${res.status}`);
      const j = await res.json();
      return (Array.isArray(j?.features) ? j.features : []).map((f) => f && f.properties).filter((p) => p && typeof p === 'object');
    } finally {
      clearTimeout(timer);
    }
  }

  // country: ISO code on offer; q: what the buyer typed (3 to 120 characters). Always resolves to a list.
  async function suggest(country, q, ip = '?') {
    const code = String(country || '').toUpperCase();
    const text = String(q ?? '').replace(/\s+/g, ' ').trim();
    if (!isAllowedCountry(code)) throw new InputError('Choose a country we ship to.', { country: 'unknown' });
    if (text.length < 3 || text.length > 120) throw new InputError('Type 3 to 120 characters.', { q: 'length' });
    const key = `${code}|${fold(text)}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < CACHE_MS) return hit.list;
    if (!take(ip)) return [];
    let list = [];
    try {
      const seen = new Set();
      for (const p of await fromSource(code, text)) {
        if (String(p.countrycode || '').toUpperCase() !== code) continue;
        const m = mapResult(code, p, text);
        if (!m || seen.has(fold(m.label))) continue;
        seen.add(fold(m.label));
        list.push(m);
        if (list.length >= MAX_OUT) break;
      }
    } catch (e) {
      log('address suggest failed', { error: e.name === 'AbortError' ? 'timeout' : 'source error' });
      return [];
    }
    cache.delete(key);
    cache.set(key, { at: now(), list });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return list;
  }

  return { suggest };
}
