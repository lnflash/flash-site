// Admin routes over HTTP, with stand-ins for Flash, Shippo and the mailer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { createStore } from '../src/store.js';

const TOKEN = 'admin-test-token-0123456789';
const ADDRESS = { name: 'Keisha Brown', street1: '12 Hope Road', city: 'Kingston', state: 'St. Andrew', country: 'JM' };

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-admin-test-'));
  const cfg = {
    mode: 'test', adminToken: TOKEN, trustProxy: false, cardPriceCents: 500, minCards: 1, maxCards: 200, shippingBufferPct: 10,
    quoteTtlSec: 900, invoiceExpiryMin: 15, publicBaseUrl: 'https://shop.example', addressValidation: false,
    shippo: { webhookHmacSecret: '', webhookToken: 'wh', webhookToleranceSec: 300 }, mail: { to: 'owner@example.com', replyTo: 'card@getflash.io' },
  };
  const sent = [];
  const mailer = { name: 'test', fail: null, async send(m) { if (mailer.fail) throw mailer.fail; sent.push(m); return { id: 'm' + sent.length }; } };
  const flash = {
    async createInvoice() { return { paymentRequest: 'lnbc1test', paymentHash: 'h', satoshis: 100 }; },
    async paymentStatus() { return 'PENDING'; },
    async satPrice() { return { base: 1, offset: 0 }; },
  };
  const track = { tracking_status: null, tracking_history: [] };
  const shippo = {
    configured: true,
    offer: [{ id: 'r1', source: 'live', carrier: 'USPS', service: 'USPS Priority Mail International', serviceToken: 'usps_pmi', estimatedDays: 8, days: '8 days', carrierCents: 3000 }],
    labelError: null,
    async rates() { return { rates: shippo.offer, messages: [] }; },
    async buyLabel() { if (shippo.labelError) throw shippo.labelError; return { transactionId: 't1', trackingNumber: '9400TEST01', labelUrl: 'https://shippo.example/label.pdf' }; },
    async registerTrack() { return null; },
    async getTrack() { return track; },
  };
  const store = createStore(dir);
  const app = createApp(cfg, { store, shippo, flash, mailer, log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}/api/cards`;
  const call = async (method, p, body, token = TOKEN) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  // One order through the public routes, as a buyer makes it.
  const q = (await call('POST', '/quote', { cards: 25, address: ADDRESS }, null)).body;
  const made = await call('POST', '/orders', { cards: 25, address: ADDRESS, organisation: 'Kingston Club', email: 'club@example.com', quoteId: q.quoteId, rateId: q.rates[0].id }, null);
  assert.equal(made.status, 201);
  const id = made.body.id;
  return { cfg, app, store, shippo, mailer, sent, track, call, id, close: () => { app.server.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const ev = (status, substatus, date) => ({ status, substatus: substatus ? { code: substatus } : null, status_date: date, status_details: status, location: { city: 'Kingston', country: 'JM' } });

test('admin routes need the token', async () => {
  const t = await setup();
  try {
    assert.equal((await t.call('GET', '/admin/orders', null, null)).status, 401);
    assert.equal((await t.call('GET', '/admin/orders', null, TOKEN + 'x')).status, 401);
    assert.equal((await t.call('POST', `/admin/orders/${t.id}/dropped-off`, null, 'nope')).status, 401);
  } finally { t.close(); }
});

test('list: one line per order, no email or street; detail: the full order with steps', async () => {
  const t = await setup();
  try {
    const list = (await t.call('GET', '/admin/orders')).body;
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'awaiting_payment');
    assert.equal(list[0].countryName, 'Jamaica');
    assert.equal(list[0].service, 'USPS Priority Mail International');
    assert.ok(!JSON.stringify(list).includes('club@example.com') && !JSON.stringify(list).includes('Hope Road'));
    const d = (await t.call('GET', `/admin/orders/${t.id}`)).body;
    assert.equal(d.address.street1, '12 Hope Road');
    assert.equal(d.orderUrl, `https://shop.example/cards/order/?id=${t.id}`);
    assert.equal(d.steps.length, 6);
    assert.equal((await t.call('GET', '/admin/orders/aaaaaaaaaaaaaaaa')).status, 404);
  } finally { t.close(); }
});

test('paid, label, dropped off, delivered: each buyer email goes once', async () => {
  const t = await setup();
  try {
    assert.equal((await t.call('POST', `/admin/orders/${t.id}/dropped-off`)).status, 409); // no label yet
    const paid = (await t.call('POST', `/admin/orders/${t.id}/simulate-paid`)).body;
    assert.equal(paid.status, 'paid');
    assert.deepEqual(t.sent.map((m) => m.to), ['owner@example.com', 'club@example.com']);
    assert.match(t.sent[1].subject, /payment received$/);
    assert.ok(paid.buyerEmails.paid.sentAt);

    const lab = (await t.call('POST', `/admin/orders/${t.id}/label`, { mode: 'api' })).body;
    assert.equal(lab.status, 'label');
    assert.equal(lab.shipment.labelUrl, 'https://shippo.example/label.pdf');
    assert.equal(t.sent.length, 2); // no email for the label alone

    const drop = (await t.call('POST', `/admin/orders/${t.id}/dropped-off`)).body;
    assert.equal(drop.status, 'dropped_off');
    assert.ok(drop.shipment.droppedOffAt);
    assert.ok(drop.steps.find((s) => s.key === 'dropped_off').done);
    assert.equal(t.sent.length, 3);
    assert.match(t.sent[2].subject, /on the way$/);
    assert.ok(t.sent[2].text.includes('9400TEST01'));
    await t.call('POST', `/admin/orders/${t.id}/dropped-off`);
    assert.equal(t.sent.length, 3); // marking twice sends nothing more

    t.track.tracking_history = [ev('TRANSIT', 'package_accepted', '2026-12-03T10:00:00Z'), ev('TRANSIT', 'package_departed', '2026-12-04T10:00:00Z')];
    t.track.tracking_status = t.track.tracking_history.at(-1);
    assert.equal((await t.call('POST', `/admin/orders/${t.id}/refresh-tracking`)).body.status, 'in_transit');
    assert.equal(t.sent.length, 3);

    t.track.tracking_history.push(ev('DELIVERED', 'delivered', '2026-12-09T15:00:00Z'));
    t.track.tracking_status = t.track.tracking_history.at(-1);
    const del = (await t.call('POST', `/admin/orders/${t.id}/refresh-tracking`)).body;
    assert.equal(del.status, 'delivered');
    assert.equal(t.sent.length, 4);
    assert.match(t.sent[3].subject, /delivered$/);
    await t.call('POST', `/admin/orders/${t.id}/refresh-tracking`);
    assert.equal(t.sent.length, 4);
    assert.deepEqual(Object.keys(del.buyerEmails).sort(), ['delivered', 'paid', 'shipped']);
  } finally { t.close(); }
});

test('a carrier scan sends the shipped email when the owner did not mark it', async () => {
  const t = await setup();
  try {
    await t.call('POST', `/admin/orders/${t.id}/simulate-paid`);
    await t.call('POST', `/admin/orders/${t.id}/label`, { mode: 'manual', carrier: 'usps', trackingNumber: '9400111899223344556677' });
    t.track.tracking_history = [ev('TRANSIT', 'package_accepted', '2026-12-03T10:00:00Z')];
    t.track.tracking_status = t.track.tracking_history[0];
    const o = (await t.call('POST', `/admin/orders/${t.id}/refresh-tracking`)).body;
    assert.equal(o.status, 'dropped_off');
    assert.deepEqual(t.sent.map((m) => m.subject.split(': ')[1]), ['25 cards to Jamaica', 'payment received', 'on the way']);
  } finally { t.close(); }
});

test('a failed buyer email is kept on the order and can be sent again', async () => {
  const t = await setup();
  try {
    t.mailer.fail = new Error('Mailgun answered HTTP 500');
    const o = (await t.call('POST', `/admin/orders/${t.id}/simulate-paid`)).body;
    assert.equal(o.status, 'paid');
    assert.ok(o.buyerEmails.paid.failedAt && !o.buyerEmails.paid.sentAt);
    const again = await t.call('POST', `/admin/orders/${t.id}/email`, { kind: 'paid' });
    assert.equal(again.status, 502);
    t.mailer.fail = null;
    const ok = await t.call('POST', `/admin/orders/${t.id}/email`, { kind: 'paid' });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.buyerEmails.paid.sentAt);
    assert.equal(t.sent.at(-1).to, 'club@example.com');
    assert.equal((await t.call('POST', `/admin/orders/${t.id}/email`, { kind: 'shipped' })).status, 409); // no label yet
    assert.equal((await t.call('POST', `/admin/orders/${t.id}/email`, { kind: 'spam' })).status, 400);
  } finally { t.close(); }
});

test('label errors carry what the admin page needs: the services on offer, or a force flag', async () => {
  const t = await setup();
  try {
    await t.call('POST', `/admin/orders/${t.id}/simulate-paid`);
    t.shippo.offer = [{ id: 'r2', source: 'live', carrier: 'USPS', service: 'USPS First-Class Package International', serviceToken: 'usps_fcpi', estimatedDays: 14, days: '14 days', carrierCents: 1500 }];
    const gone = await t.call('POST', `/admin/orders/${t.id}/label`, { mode: 'api' });
    assert.equal(gone.status, 409);
    assert.deepEqual(gone.body.fields.offered, [{ serviceToken: 'usps_fcpi', service: 'USPS First-Class Package International', carrierCents: 1500, days: '14 days' }]);

    t.shippo.labelError = Object.assign(new Error('timeout'), { status: undefined });
    assert.equal((await t.call('POST', `/admin/orders/${t.id}/label`, { mode: 'api', serviceToken: 'usps_fcpi' })).status, 502);
    const blocked = await t.call('POST', `/admin/orders/${t.id}/label`, { mode: 'api', serviceToken: 'usps_fcpi' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.fields.needsForce, true);
    assert.equal((await t.call('GET', '/admin/orders')).body[0].labelUnclear, true);
    t.shippo.labelError = null;
    const forced = await t.call('POST', `/admin/orders/${t.id}/label`, { mode: 'api', serviceToken: 'usps_fcpi', force: true });
    assert.equal(forced.status, 200);
    assert.equal(forced.body.shipment.service, 'USPS First-Class Package International');
  } finally { t.close(); }
});
