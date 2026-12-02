// Price and parcel maths. All money is whole US cents; all weights are grams.
// Pure functions, unit tested in test/pricing.test.js.

// Parcel bands from the shipping research (2026-12-01). A card with its sleeve is about 6.5 g.
export const GRAMS_PER_CARD = 6.5;
export const PARCEL_BANDS = [
  // up to N cards: packaging weight and outer size in cm
  { maxCards: 10, name: 'Padded mailer', packagingGrams: 35, length: 25, width: 18, height: 2 },
  { maxCards: 50, name: 'Small box', packagingGrams: 120, length: 20, width: 15, height: 5 },
  { maxCards: 200, name: 'Box', packagingGrams: 250, length: 25, width: 18, height: 10 },
];

export function bandFor(cards) {
  if (!Number.isInteger(cards) || cards < 1) throw new RangeError('cards must be a whole number, 1 or more');
  const band = PARCEL_BANDS.find((b) => cards <= b.maxCards);
  if (!band) throw new RangeError(`more than ${PARCEL_BANDS.at(-1).maxCards} cards is quoted by hand`);
  return band;
}

// The parcel Shippo needs. Weight rounds up to the next 10 g.
export function parcelFor(cards) {
  const band = bandFor(cards);
  const grams = Math.ceil((band.packagingGrams + cards * GRAMS_PER_CARD) / 10) * 10;
  return {
    band: band.name,
    length: String(band.length),
    width: String(band.width),
    height: String(band.height),
    distance_unit: 'cm',
    weight: String(grams),
    mass_unit: 'g',
  };
}

// Fixed table from the research addendum, used when no live rate is available.
// Prices already include the 10 percent buffer. Whole dollars per band: [up to 10, 11 to 50, 51 to 200].
export const FALLBACK_ZONES = {
  US: { label: 'US', service: 'USPS Ground Advantage', days: '2 to 5 days', prices: [8, 11, 20] },
  CARIB_LATAM: { label: 'Caribbean and Latin America', service: 'USPS First-Class Package International', days: '2 to 5 weeks', prices: [25, 38, 90] },
  ASIA: { label: 'Asia', service: 'USPS First-Class Package International', days: '2 to 5 weeks', prices: [30, 45, 100] },
  AFRICA: { label: 'Africa', service: 'USPS First-Class Package International', days: '2 to 5 weeks', prices: [35, 55, 150] },
};
// Only the countries the research priced. Anything else needs a live rate or a hand quote.
export const FALLBACK_COUNTRY_ZONE = {
  US: 'US', JM: 'CARIB_LATAM', SV: 'CARIB_LATAM', TT: 'CARIB_LATAM', ID: 'ASIA', NG: 'AFRICA', MW: 'AFRICA', UG: 'AFRICA',
};

export function fallbackRate(country, cards) {
  const zoneKey = FALLBACK_COUNTRY_ZONE[country];
  if (!zoneKey) return null;
  const zone = FALLBACK_ZONES[zoneKey];
  const i = PARCEL_BANDS.indexOf(bandFor(cards));
  return {
    id: `table-${zoneKey}-${i}`,
    source: 'table',
    carrier: zone.service.split(' ')[0],
    service: zone.service,
    days: zone.days,
    estimatedDays: null,
    shippingCents: zone.prices[i] * 100,
  };
}

// Live carrier cost plus the buffer, rounded up to a whole dollar so the total reads cleanly.
export function bufferedShippingCents(carrierCents, bufferPct) {
  if (!Number.isInteger(carrierCents) || carrierCents < 0) throw new RangeError('carrierCents must be whole cents');
  const withBuffer = Math.ceil((carrierCents * (100 + bufferPct)) / 100);
  return Math.ceil(withBuffer / 100) * 100;
}

// "12.34" -> 1234. Rejects anything that is not a plain decimal amount.
export function amountToCents(amount) {
  const s = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new RangeError(`bad amount ${amount}`);
  const [d, f = ''] = s.split('.');
  const cents = Number(d) * 100 + Number((f + '00').slice(0, 2));
  return Number(f.slice(2)) > 0 ? cents + 1 : cents; // round any fraction of a cent up
}

export function totals(cards, cardPriceCents, shippingCents) {
  const cardsCents = cards * cardPriceCents;
  return { cards, cardPriceCents, cardsCents, shippingCents, totalCents: cardsCents + shippingCents };
}

// Flash realtimePrice gives the price of one sat in cents as base / 10^offset.
export function centsToSats(cents, satPrice) {
  if (!satPrice || !satPrice.base) return null;
  const centsPerSat = Number(satPrice.base) / 10 ** Number(satPrice.offset);
  if (!(centsPerSat > 0)) return null;
  return Math.ceil(cents / centsPerSat);
}

export function formatUsd(cents) {
  return '$' + (cents / 100).toFixed(2).replace(/\.00$/, '');
}
