import fs from 'node:fs';
// Countries the checkout offers, and how each one's address form looks.
// Names come from Intl.DisplayNames, so only ISO codes live here.

const ALL = ('AD AE AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BW BZ ' +
  'CA CD CF CG CH CI CK CL CM CN CO CR CV CW CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FK FM FO FR ' +
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HU ID IE IL IM IN IQ IS IT JE JM JO JP ' +
  'KE KG KH KM KN KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ ' +
  'MR MS MT MU MV MW MX MY MZ NA NC NE NG NI NL NO NP NR NZ OM PA PE PF PG PH PK PL PM PR PS PT PW PY QA ' +
  'RE RO RS RW SA SB SE SG SH SI SK SL SM SN SO SR ST SV SX SZ TC TD TG TH TJ TL TN TO TR TT TV TW TZ UA ' +
  'UG US UY UZ VA VC VE VG VI VN VU WF WS XK YT ZA ZM ZW').split(' ');

// Left out: US sanctions (CU IR KP SY RU BY) and USPS suspended service (AF BT HT KI SC SS SD TM YE).
// None of those codes appear in ALL above; this list is kept so the choice is visible and testable.
export const BLOCKED = ['AF', 'BT', 'BY', 'CU', 'HT', 'IR', 'KI', 'KP', 'RU', 'SC', 'SD', 'SS', 'SY', 'TM', 'YE'];

// Shown first in the picker.
export const POPULAR = ['US', 'JM', 'SV', 'TT', 'NG', 'UG', 'MW', 'ID'];

// Address rules per country come from Google's open address metadata, built once into
// address-data.json by scripts/build-address-data.mjs (the page reads the same file from /cards/).
const DATA = JSON.parse(fs.readFileSync(new URL('./address-data.json', import.meta.url), 'utf8')).countries;
const FALLBACK = { f: ['city'], r: ['city'], l: { city: 'Town or city' } };

export const COUNTRY_CODES = ALL.filter((c) => !BLOCKED.includes(c));

export function isAllowedCountry(code) {
  return typeof code === 'string' && COUNTRY_CODES.includes(code);
}

// Which fields show, in what order, what they are called, which are required, and the region list.
export function addressRules(code) {
  const d = DATA[code] || FALLBACK;
  const state = (f) => (!d.f.includes(f) ? 'hidden' : d.r.includes(f) ? 'required' : 'optional');
  return {
    order: d.f,
    city: state('city'),
    cityLabel: d.l.city || 'Town or city',
    region: state('state'),
    regionLabel: d.l.state || 'Region',
    regionRequired: state('state') === 'required',
    regions: d.s ? d.s.map(([value, label]) => ({ value, label: label || value })) : null,
    postcode: state('zip'),
    postcodeLabel: d.l.zip || 'Postal code',
    postcodePattern: d.z ? `^(?:${d.z})$` : null,
    postcodeExample: d.ze || null,
  };
}

// Letters and digits only, lower case, no accents: "St Andrew" finds "St. Andrew".
export function fold(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// The list value for what the buyer typed or picked (value or name), or null when it is not on the list.
export function regionValue(code, input) {
  const list = addressRules(code).regions;
  if (!list) return null;
  const f = fold(input);
  const hit = list.find((r) => fold(r.value) === f || fold(r.label) === f);
  return hit ? hit.value : null;
}

let names;
export function countryName(code) {
  try {
    names = names || new Intl.DisplayNames(['en'], { type: 'region' });
    return names.of(code) || code;
  } catch {
    return code;
  }
}

// The list the page needs: code, rules. The page makes names and flags itself.
export function countryTable() {
  return COUNTRY_CODES.map((code) => ({ code }));
}
