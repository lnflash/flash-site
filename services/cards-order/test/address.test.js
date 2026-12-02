import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressRules, regionValue, COUNTRY_CODES } from '../src/countries.js';
import { readAddress } from '../src/orders.js';

const full = (a) => readAddress({ name: 'A B', street1: '1 Main St', ...a });

test('the page and the service read the same address data', () => {
  const page = fs.readFileSync(new URL('../../../cards/address-data.json', import.meta.url), 'utf8');
  const svc = fs.readFileSync(new URL('../src/address-data.json', import.meta.url), 'utf8');
  assert.equal(page, svc);
});

test('every country on offer has data; Macao is street only', () => {
  const data = JSON.parse(fs.readFileSync(new URL('../src/address-data.json', import.meta.url), 'utf8')).countries;
  for (const c of COUNTRY_CODES) assert.ok(data[c], c);
  assert.deepEqual(addressRules('MO').order, []);
  assert.ok(full({ country: 'MO' }).complete);
});

test('US: state list, ZIP required and checked', () => {
  const r = addressRules('US');
  assert.equal(r.region, 'required');
  assert.equal(r.postcode, 'required');
  assert.equal(r.postcodeLabel, 'ZIP code');
  assert.equal(regionValue('US', 'California'), 'CA');
  assert.ok(full({ country: 'US', city: 'Austin', state: 'TX', zip: '78701' }).complete);
  assert.ok(full({ country: 'US', city: 'Austin', state: 'Texas', zip: '78701-1234' }).complete);
  assert.equal(full({ country: 'US', city: 'Austin', state: 'TX', zip: '7870' }).fields.zip, 'Check the zip code.');
  assert.ok(full({ country: 'US', city: 'Austin', zip: '78701' }).fields.state);
  assert.ok(full({ country: 'US', city: 'Austin', state: 'Narnia', zip: '78701' }).fields.state);
  assert.equal(full({ country: 'US', city: 'Austin', state: 'texas', zip: '78701' }).address.state, 'TX');
});

test('GB: post town and postcode, no region', () => {
  const r = addressRules('GB');
  assert.equal(r.cityLabel, 'Post town');
  assert.equal(r.region, 'hidden');
  assert.ok(full({ country: 'GB', city: 'London', zip: 'EC1Y 8SY' }).complete);
  assert.ok(full({ country: 'GB', city: 'London', zip: 'ec1y 8sy' }).complete);
  assert.ok(full({ country: 'GB', city: 'London', zip: '12345' }).fields.zip);
  assert.equal(full({ country: 'GB', city: 'London', state: 'Kent', zip: 'EC1Y 8SY' }).address.state, '');
});

test('CA: province list and postal code', () => {
  assert.equal(addressRules('CA').regionLabel, 'Province');
  assert.ok(full({ country: 'CA', city: 'Montreal', state: 'Quebec', zip: 'H3Z 2Y7' }).complete);
  assert.ok(full({ country: 'CA', city: 'Montreal', state: 'QC', zip: 'H3Z2Y' }).fields.zip);
});

test('IN: PIN code of six digits', () => {
  const r = addressRules('IN');
  assert.equal(r.postcodeLabel, 'PIN code');
  assert.ok(full({ country: 'IN', city: 'Delhi', state: 'Delhi', zip: '110034' }).complete);
  assert.ok(full({ country: 'IN', city: 'Delhi', state: 'Delhi', zip: '11003' }).fields.zip);
});

test('JM: parish list, no postcode', () => {
  const r = addressRules('JM');
  assert.equal(r.regionLabel, 'Parish');
  assert.equal(r.postcode, 'hidden');
  assert.equal(r.regions.length, 14);
  assert.equal(regionValue('JM', 'St Andrew'), 'St. Andrew');
  const a = full({ country: 'JM', city: 'Kingston', state: 'st andrew', zip: '12345' });
  assert.ok(a.complete);
  assert.equal(a.address.zip, '');
  assert.equal(a.address.state, 'St. Andrew');
  assert.ok(full({ country: 'JM', city: 'Kingston' }).fields.state);
});

test('NG and ID: state and province lists', () => {
  assert.equal(addressRules('NG').regions.length, 37);
  assert.ok(full({ country: 'NG', city: 'Lagos', state: 'Lagos' }).complete);
  assert.equal(addressRules('ID').regionLabel, 'Province');
  assert.ok(full({ country: 'ID', city: 'Jakarta', state: 'Jakarta', zip: '10220' }).complete);
  assert.ok(full({ country: 'ID', city: 'Jakarta', state: 'Jakarta', zip: '1022' }).fields.zip);
});
