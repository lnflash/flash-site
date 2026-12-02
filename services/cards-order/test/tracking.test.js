import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSteps } from '../src/tracking.js';

const base = { paidAt: '2026-12-02T10:00:00Z', shipment: { labelAt: '2026-12-02T12:00:00Z' }, tracking: { events: [] } };
const ev = (status, substatus, date) => ({ status, substatus, date, where: '', text: '' });
const done = (s) => s.steps.filter((x) => x.done).map((x) => x.key);

test('paid only', () => {
  const s = buildSteps({ paidAt: base.paidAt, tracking: { events: [] } });
  assert.deepEqual(done(s), ['paid']);
  assert.equal(s.steps[0].current, true);
});

test('label, drop-off, transit, out for delivery, delivered', () => {
  const o = structuredClone(base);
  assert.deepEqual(done(buildSteps(o)), ['paid', 'label']);
  o.tracking.events.push(ev('TRANSIT', 'package_accepted', '2026-12-03T09:00:00Z'));
  let s = buildSteps(o);
  assert.deepEqual(done(s), ['paid', 'label', 'dropped_off']);
  assert.equal(s.steps[2].date, '2026-12-03T09:00:00Z');
  o.tracking.events.push(ev('TRANSIT', 'package_departed', '2026-12-04T09:00:00Z'));
  assert.equal(buildSteps(o).steps[3].date, '2026-12-04T09:00:00Z');
  o.tracking.events.push(ev('TRANSIT', 'out_for_delivery', '2026-12-08T07:00:00Z'));
  assert.deepEqual(done(buildSteps(o)), ['paid', 'label', 'dropped_off', 'in_transit', 'out_for_delivery']);
  o.tracking.events.push(ev('DELIVERED', 'delivered', '2026-12-08T15:00:00Z'));
  s = buildSteps(o);
  assert.equal(s.steps.every((x) => x.done), true);
  assert.equal(s.steps[5].current, true);
});

test('a delivered event alone marks the earlier steps done without dates', () => {
  const o = { paidAt: base.paidAt, shipment: { labelAt: base.shipment.labelAt }, tracking: { events: [ev('DELIVERED', '', '2026-12-09T00:00:00Z')] } };
  const s = buildSteps(o);
  assert.equal(s.steps.every((x) => x.done), true);
  assert.equal(s.steps[3].date, null);
});

test('events arrive out of order', () => {
  const o = structuredClone(base);
  o.tracking.events.push(ev('TRANSIT', 'package_departed', '2026-12-05T00:00:00Z'), ev('TRANSIT', 'package_accepted', '2026-12-03T00:00:00Z'));
  const s = buildSteps(o);
  assert.equal(s.steps[2].date, '2026-12-03T00:00:00Z');
  assert.equal(s.steps[3].date, '2026-12-05T00:00:00Z');
});

test('a returned parcel is a problem', () => {
  const o = structuredClone(base);
  o.tracking.events.push(ev('TRANSIT', 'package_accepted', '2026-12-03T00:00:00Z'), ev('RETURNED', 'return_to_sender', '2026-12-10T00:00:00Z'));
  assert.equal(buildSteps(o).problem.status, 'RETURNED');
});

test("Shippo's current status decides a problem, not the latest date", () => {
  const o = structuredClone(base);
  o.tracking.events.push(ev('TRANSIT', '', '2026-12-03T00:00:00Z'), ev('DELIVERED', '', '2026-12-04T00:00:00Z'), ev('FAILURE', '', '2026-12-04T12:00:00Z'));
  o.tracking.current = ev('DELIVERED', '', '2026-12-04T00:00:00Z');
  assert.equal(buildSteps(o).problem, null);
  const p = structuredClone(base);
  p.tracking.events.push(ev('TRANSIT', '', '2026-12-03T00:00:00Z'), ev('FAILURE', '', '2026-12-04T12:00:00Z'));
  p.tracking.current = ev('FAILURE', '', '2026-12-04T12:00:00Z');
  assert.equal(buildSteps(p).problem.status, 'FAILURE');
});
