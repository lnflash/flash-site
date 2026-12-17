import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAddressSuggest, USER_AGENT } from '../src/address-suggest.js';

// No network: the source is a fake that answers in Photon's shape.
const US_DC = { countrycode: 'US', housenumber: '1600', street: 'Pennsylvania Avenue Northwest', city: 'Washington', state: 'District of Columbia', postcode: '20500' };
const CA_ONE = { countrycode: 'CA', housenumber: '1600', street: 'Pennsylvania Avenue', city: 'Toronto', state: 'Ontario', postcode: 'M1M 1M1' };
const JM_HOPE = { countrycode: 'JM', name: 'Hope Road', city: 'Kingston', district: 'Liguanea', county: 'Saint Andrew', osm_key: 'highway' };

function setup({ features = [], fail, hang, perIpHour = 60, dailyCap = 3000, timeoutMs = 2500 } = {}) {
  const logs = [];
  const calls = [];
  const fetch = (url, opts) => {
    calls.push({ url, opts });
    if (fail) return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
    if (hang) return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ features: features.map((properties) => ({ properties })) }) });
  };
  const cfg = { addressSuggest: { url: 'https://photon.example/api/', perIpHour, dailyCap, timeoutMs } };
  const s = createAddressSuggest({ cfg, fetch, log: (msg, extra) => logs.push(JSON.stringify({ msg, ...extra })) });
  return { s, logs, calls };
}

test('suggest: keeps only the chosen country and maps US fields to the page (state code, ZIP)', async () => {
  const { s, calls } = setup({ features: [CA_ONE, US_DC, JM_HOPE] });
  const out = await s.suggest('US', '1600 Pennsylvania', '1.2.3.4');
  assert.deepEqual(out, [{ label: '1600 Pennsylvania Avenue Northwest, Washington, DC, 20500', street1: '1600 Pennsylvania Avenue Northwest', city: 'Washington', state: 'DC', zip: '20500' }]);
  const u = new URL(calls[0].url);
  assert.equal(u.searchParams.get('q'), '1600 Pennsylvania, United States');
  assert.equal(u.searchParams.get('limit'), '10');
  assert.equal(calls[0].opts.headers['User-Agent'], USER_AGENT);
});

test('suggest: JM parish from the county, no postcode, the typed house number kept in front', async () => {
  const { s } = setup({ features: [JM_HOPE, US_DC] });
  const out = await s.suggest('JM', '12 Hope Rd', '1.2.3.4');
  assert.deepEqual(out, [{ label: '12 Hope Road, Kingston, St. Andrew', street1: '12 Hope Road', city: 'Kingston', state: 'St. Andrew', zip: '' }]);
  const plain = await setup({ features: [JM_HOPE] }).s.suggest('JM', 'Hope Rd');
  assert.equal(plain[0].street1, 'Hope Road');
});

test('suggest: at most five, no repeats, a bad postcode is left out', async () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ countrycode: 'US', street: `Main Street ${i % 7}`, city: 'Austin', state: 'Texas', postcode: i ? '78701' : 'XX' }));
  const out = await setup({ features: many }).s.suggest('US', 'Main Street');
  assert.equal(out.length, 5);
  assert.equal(new Set(out.map((x) => x.label)).size, 5);
  assert.equal(out[0].zip, '');
  assert.equal(out[0].state, 'TX');
});

test('suggest: per-IP cap gives an empty list; cached answers are not counted', async () => {
  const { s, calls } = setup({ features: [US_DC], perIpHour: 2 });
  assert.equal((await s.suggest('US', '1600 Penn', 'ip-a')).length, 1);
  assert.equal((await s.suggest('US', '1600 Penn', 'ip-a')).length, 1); // cache
  assert.equal((await s.suggest('US', '1600 Pennsy', 'ip-a')).length, 1);
  assert.deepEqual(await s.suggest('US', '1600 Pennsylv', 'ip-a'), []);
  assert.equal(calls.length, 2);
  assert.equal((await s.suggest('US', '1600 Pennsylv', 'ip-b')).length, 1);
});

test('suggest: daily cap gives an empty list', async () => {
  const { s } = setup({ features: [US_DC], dailyCap: 1 });
  assert.equal((await s.suggest('US', 'aaa', 'ip-a')).length, 1);
  assert.deepEqual(await s.suggest('US', 'bbb', 'ip-b'), []);
});

test('suggest: a timeout or a failing source gives an empty list', async () => {
  const t0 = Date.now();
  assert.deepEqual(await setup({ hang: true, timeoutMs: 50 }).s.suggest('US', '1600 Penn'), []);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(await setup({ fail: true }).s.suggest('US', '1600 Penn'), []);
});

test('suggest: bad input refused', async () => {
  const { s, calls } = setup({ features: [US_DC] });
  for (const [c, q] of [['KP', 'Main Street'], ['', 'Main Street'], ['ZZ', 'Main'], ['US', 'ab'], ['US', '  a  '], ['US', 'x'.repeat(121)], ['US', null]]) {
    await assert.rejects(s.suggest(c, q), (e) => e.status === 400, `${c} ${q}`);
  }
  assert.equal(calls.length, 0);
});

test('suggest: nothing logged carries the query or the address', async () => {
  const { s, logs } = setup({ hang: true, timeoutMs: 20, perIpHour: 1 });
  await s.suggest('JM', '12 Hope Road', 'ip-a');
  await s.suggest('JM', '14 Hope Road', 'ip-a');
  await setup({ fail: true }).s.suggest('JM', '12 Hope Road');
  assert.ok(logs.length >= 2);
  for (const l of logs) assert.ok(!/hope|kingston|ip-a/i.test(l), l);
});

test('suggest: mock source answers without the network', async () => {
  const s = createAddressSuggest({ cfg: { addressSuggest: { url: 'mock', perIpHour: 60, dailyCap: 100, timeoutMs: 100 } }, fetch: () => { throw new Error('no network'); } });
  const out = await s.suggest('JM', 'Hope');
  assert.deepEqual(out.map((x) => x.label), ['Hope Road, Kingston, St. Andrew', 'Hope Boulevard, Kingston, St. Andrew']);
});
