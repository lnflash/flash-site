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

// Countries where most addresses have no postal code: the field is hidden.
const NO_POSTCODE = new Set(['AE', 'AG', 'AO', 'AW', 'BF', 'BI', 'BJ', 'BO', 'BQ', 'BS', 'BZ', 'CD', 'CF', 'CG', 'CI',
  'CK', 'CM', 'CW', 'DJ', 'DM', 'ER', 'FJ', 'GA', 'GD', 'GH', 'GM', 'GQ', 'GY', 'HK', 'JM', 'KM', 'KN', 'LC', 'ML',
  'MO', 'MR', 'MW', 'NR', 'QA', 'RW', 'SB', 'SL', 'SR', 'ST', 'SX', 'TD', 'TG', 'TL', 'TO', 'TV', 'UG', 'VU', 'ZW']);

// Countries where the postal code is required, with a light format check.
const POSTCODE_RE = {
  US: /^\d{5}(-\d{4})?$/, CA: /^[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d$/, GB: /^[A-Za-z]{1,2}\d[A-Za-z\d]? ?\d[A-Za-z]{2}$/,
  AU: /^\d{4}$/, DE: /^\d{5}$/, FR: /^\d{5}$/, NL: /^\d{4} ?[A-Za-z]{2}$/, MX: /^\d{5}$/, BR: /^\d{5}-?\d{3}$/,
  IN: /^\d{6}$/, ID: /^\d{5}$/, ES: /^\d{5}$/, IT: /^\d{5}$/, JP: /^\d{3}-?\d{4}$/, PH: /^\d{4}$/,
};

// Countries with a required region line, and what it is called.
const REGION = {
  US: { label: 'State', required: true }, CA: { label: 'Province', required: true }, AU: { label: 'State', required: true },
  MX: { label: 'State', required: true }, BR: { label: 'State', required: true }, IN: { label: 'State', required: true },
  JM: { label: 'Parish', required: true }, NG: { label: 'State', required: true }, ID: { label: 'Province', required: false },
  IE: { label: 'County', required: false }, SV: { label: 'Department', required: false }, PH: { label: 'Province', required: false },
};

export const COUNTRY_CODES = ALL.filter((c) => !BLOCKED.includes(c));

export function isAllowedCountry(code) {
  return typeof code === 'string' && COUNTRY_CODES.includes(code);
}

export function addressRules(code) {
  const postcode = NO_POSTCODE.has(code) ? 'hidden' : POSTCODE_RE[code] ? 'required' : 'optional';
  const region = REGION[code] || { label: 'Region', required: false };
  return {
    postcode,
    postcodeLabel: code === 'US' ? 'ZIP code' : 'Postal code',
    postcodePattern: POSTCODE_RE[code] ? POSTCODE_RE[code].source : null,
    regionLabel: region.label,
    regionRequired: region.required,
  };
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
  return COUNTRY_CODES.map((code) => ({ code, ...addressRules(code) }));
}
