import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amountToCents, bandFor, bufferedShippingCents, centsToSats, fallbackRate, formatUsd, parcelFor, totals } from '../src/pricing.js';

test('parcel bands follow the research weights', () => {
  assert.equal(bandFor(1).name, 'Padded mailer');
  assert.equal(bandFor(10).name, 'Padded mailer');
  assert.equal(bandFor(11).name, 'Small box');
  assert.equal(bandFor(50).name, 'Small box');
  assert.equal(bandFor(51).name, 'Box');
  assert.equal(bandFor(200).name, 'Box');
  assert.throws(() => bandFor(201), RangeError);
  assert.throws(() => bandFor(0), RangeError);
  assert.throws(() => bandFor(2.5), RangeError);
});

test('parcel weight is packaging plus cards, rounded up to 10 g', () => {
  assert.equal(parcelFor(10).weight, '100'); // 35 + 65
  assert.equal(parcelFor(1).weight, '50'); // 41.5 -> 50
  assert.equal(parcelFor(50).weight, '450'); // 120 + 325 = 445 -> 450
  assert.equal(parcelFor(200).weight, '1550'); // 250 + 1300
  assert.deepEqual(Object.keys(parcelFor(5)).sort(), ['band', 'distance_unit', 'height', 'length', 'mass_unit', 'weight', 'width']);
  assert.equal(parcelFor(5).mass_unit, 'g');
});

test('fallback table by country and band', () => {
  assert.equal(fallbackRate('US', 10).shippingCents, 800);
  assert.equal(fallbackRate('JM', 11).shippingCents, 3800);
  assert.equal(fallbackRate('ID', 200).shippingCents, 10000);
  assert.equal(fallbackRate('NG', 51).shippingCents, 15000);
  assert.equal(fallbackRate('DE', 10), null);
  assert.equal(fallbackRate('UG', 1).source, 'table');
});

test('buffer then round up to a whole dollar', () => {
  assert.equal(bufferedShippingCents(1700, 10), 1900); // 18.70 -> 19
  assert.equal(bufferedShippingCents(1000, 10), 1100); // exactly 11
  assert.equal(bufferedShippingCents(1001, 10), 1200); // 11.011 -> 12
  assert.equal(bufferedShippingCents(0, 10), 0);
  assert.equal(bufferedShippingCents(999, 0), 1000);
  assert.throws(() => bufferedShippingCents(10.5, 10), RangeError);
});

test('Shippo amount strings to cents, fractions of a cent round up', () => {
  assert.equal(amountToCents('17.00'), 1700);
  assert.equal(amountToCents('5.4'), 540);
  assert.equal(amountToCents('12'), 1200);
  assert.equal(amountToCents('3.141'), 315);
  assert.throws(() => amountToCents('-1'), RangeError);
  assert.throws(() => amountToCents('abc'), RangeError);
});

test('totals: cards times price plus shipping', () => {
  assert.deepEqual(totals(12, 500, 2500), { cards: 12, cardPriceCents: 500, cardsCents: 6000, shippingCents: 2500, totalCents: 8500 });
});

test('cents to sats with Flash realtimePrice', () => {
  const p = { base: 59823191406, offset: 12 }; // 0.0598 cents per sat
  assert.equal(centsToSats(8500, p), Math.ceil(8500 / 0.059823191406));
  assert.equal(centsToSats(100, null), null);
  assert.equal(centsToSats(100, { base: 0, offset: 12 }), null);
});

test('formatUsd', () => {
  assert.equal(formatUsd(8500), '$85');
  assert.equal(formatUsd(1250), '$12.50');
});
