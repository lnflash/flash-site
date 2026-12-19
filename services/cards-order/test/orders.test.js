// Money-path tests for the order flow, with stand-ins for Flash, Shippo and the mailer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrders } from '../src/orders.js';
import { createStore } from '../src/store.js';
import { loadConfig } from '../src/config.js';

const ADDRESS = { name: 'Ana Buyer', street1: '1 Main St', city: 'Austin', state: 'TX', zip: '78701', country: 'US' };

function setup({ mode = 'test', flashStatus = 'PENDING', liveRates } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-order-test-'));
  const cfg = {
    mode, cardPriceCents: 500, minCards: 1, maxCards: 200, shippingBufferPct: 10, quoteTtlSec: 900, invoiceExpiryMin: 15,
    publicBaseUrl: 'http://localhost', mail: { to: 'card@example.com' },
  };
  const store = createStore(dir);
  const calls = { invoices: [], status: 0, emails: 0, labels: [], mail: [] };
  const flash = {
    status: flashStatus,
    async createInvoice(a) { calls.invoices.push(a); return { paymentRequest: 'lnbc1test' + calls.invoices.length, paymentHash: 'h', satoshis: 100 }; },
    async paymentStatus() { calls.status += 1; await new Promise((r) => setTimeout(r, 5)); return flash.status; },
    async satPrice() { return { base: 1, offset: 0 }; },
  };
  const rates = liveRates || [
    { id: 'r-cheap', source: 'live', carrier: 'USPS', service: 'USPS Ground Advantage', serviceToken: 'usps_ground_advantage', estimatedDays: 4, days: '4 days', carrierCents: 512 },
    { id: 'r-fast', source: 'live', carrier: 'USPS', service: 'USPS Priority Mail Express', serviceToken: 'usps_priority_express', estimatedDays: 1, days: '1 day', carrierCents: 3050 },
  ];
  const shippo = {
    configured: true,
    labelError: null,
    async rates() { return { rates: shippo.override || rates, messages: [] }; },
    async buyLabel(rateId) {
      calls.labels.push(rateId);
      if (shippo.labelError) throw shippo.labelError;
      return { transactionId: 't1', trackingNumber: '9400TEST', labelUrl: 'https://x/label.pdf' };
    },
  };
  const mailer = { name: 'test', fail: null, async send(m) { if (mailer.fail) throw mailer.fail; calls.emails += 1; calls.mail.push(m); return { id: 'm' + calls.emails }; } };
  const orders = createOrders({ cfg, store, shippo, flash, mailer });
  return { cfg, store, flash, shippo, mailer, orders, calls, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

async function quoteAndOrder(t, extra = {}, cards = 10) {
  const q = await t.orders.quote({ cards, address: ADDRESS });
  const rateId = q.rates[0].id;
  const o = await t.orders.createOrder({ cards, address: ADDRESS, organisation: 'Org', email: 'a@b.co', quoteId: q.quoteId, rateId, ...extra });
  return { q, o };
}

test('the invoice is for the server-side total; amounts sent by the client are ignored', async () => {
  const t = setup();
  try {
    const { q, o } = await quoteAndOrder(t, { totalCents: 1, shippingCents: 0, cardPriceCents: 1, amountCents: 1 });
    // 512 carrier cents + 10 percent = 563.2 -> 564, rounded up to 600.
    assert.equal(q.rates[0].shippingCents, 600);
    assert.equal(o.totals.totalCents, 10 * 500 + 600);
    assert.equal(t.calls.invoices.length, 1);
    assert.equal(t.calls.invoices[0].amountCents, 5600);
  } finally { t.cleanup(); }
});

test('a quote cannot be reused, stretched to more cards, moved to another address, or given a foreign rate', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 1, address: ADDRESS });
    const base = { address: ADDRESS, organisation: 'Org', email: 'a@b.co', quoteId: q.quoteId, rateId: q.rates[0].id };
    await assert.rejects(t.orders.createOrder({ ...base, cards: 50 }), (e) => e.status === 409);
    await assert.rejects(t.orders.createOrder({ ...base, cards: 1, address: { ...ADDRESS, country: 'NG', state: 'Lagos', zip: '' } }), (e) => e.status === 409);
    await assert.rejects(t.orders.createOrder({ ...base, cards: 1, rateId: 'table-US-0' }), (e) => Boolean(e.fields?.rate));
    await assert.rejects(t.orders.createOrder({ ...base, cards: 1, quoteId: 'made-up' }), (e) => e.status === 409);
    const o = await t.orders.createOrder({ ...base, cards: 1 });
    assert.equal(o.cards, 1);
    await assert.rejects(t.orders.createOrder({ ...base, cards: 1 }), (e) => e.status === 409); // used once
    assert.equal(t.calls.invoices.length, 1);
  } finally { t.cleanup(); }
});

test('a quote older than its time to live is refused', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 2, address: ADDRESS });
    t.orders._quotes.get(q.quoteId).createdAt -= 901 * 1000;
    await assert.rejects(t.orders.createOrder({ cards: 2, address: ADDRESS, organisation: 'Org', email: 'a@b.co', quoteId: q.quoteId, rateId: q.rates[0].id }), (e) => e.status === 409);
  } finally { t.cleanup(); }
});

test('a payment is recorded once, with one email, when polls race', async () => {
  const t = setup({ flashStatus: 'PAID' });
  try {
    const { o } = await quoteAndOrder(t);
    await Promise.all([t.orders.refreshPayment(o.id), t.orders.refreshPayment(o.id, { force: true }), t.orders.sweep(), t.orders.sweep()]);
    const saved = t.store.get(o.id);
    assert.equal(saved.status, 'paid');
    // One to the owner, one to the buyer.
    assert.deepEqual(t.calls.mail.map((m) => m.to), ['card@example.com', 'a@b.co']);
    assert.equal(saved.notes.filter((n) => n.includes(' paid (')).length, 1);
  } finally { t.cleanup(); }
});

test('an invoice our clock expired but Flash still calls pending is checked again, and a late payment counts', async () => {
  const t = setup({ flashStatus: 'PENDING' });
  try {
    const { o } = await quoteAndOrder(t);
    await t.store.update(o.id, (x) => { x.payUntil = x.invoice.expiresAt = new Date(Date.now() - 6 * 60_000).toISOString(); });
    await t.orders.refreshPayment(o.id, { force: true });
    let saved = t.store.get(o.id);
    assert.equal(saved.status, 'expired');
    assert.equal(saved.invoice.expiredBy, 'clock');

    // Within a minute of the last check the late check waits; after it, a payment is picked up by the sweep.
    t.flash.status = 'PAID';
    const before = t.calls.status;
    await t.orders.sweep();
    assert.equal(t.calls.status, before);
    await t.store.update(o.id, (x) => { x.invoice.checkedAt = new Date(Date.now() - 61_000).toISOString(); });
    await t.orders.sweep();
    saved = t.store.get(o.id);
    assert.equal(saved.status, 'paid');
    assert.ok(saved.paidAt);
    assert.equal(t.calls.emails, 2);
  } finally { t.cleanup(); }
});

test('an invoice Flash calls expired is not checked again', async () => {
  const t = setup({ flashStatus: 'EXPIRED' });
  try {
    const { o } = await quoteAndOrder(t);
    await t.orders.refreshPayment(o.id, { force: true });
    assert.equal(t.store.get(o.id).invoice.expiredBy, 'flash');
    const n = t.calls.status;
    await t.orders.refreshPayment(o.id, { force: true });
    await t.orders.sweep();
    assert.equal(t.calls.status, n);
  } finally { t.cleanup(); }
});

test('simulate-paid works only in test mode and only on test orders', async () => {
  const live = setup({ mode: 'live' });
  try {
    const { o } = await quoteAndOrder(live);
    await assert.rejects(live.orders.simulatePaid(o.id), (e) => e.status === 403);
    assert.equal(live.store.get(o.id).paidAt, null);
  } finally { live.cleanup(); }

  const t = setup();
  try {
    const { o } = await quoteAndOrder(t);
    await t.store.update(o.id, (x) => { x.mode = 'live'; });
    await assert.rejects(t.orders.simulatePaid(o.id), (e) => e.status === 403);
    assert.equal(t.store.get(o.id).paidAt, null);
  } finally { t.cleanup(); }
});

test('labels: never for another mode, never twice after an unclear answer, never a silent service swap', async () => {
  const t = setup({ flashStatus: 'PAID' });
  try {
    const { o } = await quoteAndOrder(t);
    await t.orders.refreshPayment(o.id, { force: true });

    await t.store.update(o.id, (x) => { x.mode = 'live'; });
    await assert.rejects(t.orders.label(o.id, { mode: 'api' }), (e) => e.status === 409);
    await t.store.update(o.id, (x) => { x.mode = 'test'; });

    // Shippo times out: the attempt is saved, and a retry needs force.
    t.shippo.labelError = Object.assign(new Error('Shippo unreachable: TimeoutError'), { status: 0 });
    await assert.rejects(t.orders.label(o.id, { mode: 'api' }));
    assert.equal(t.store.get(o.id).labelAttempt.ambiguous, true);
    t.shippo.labelError = null;
    await assert.rejects(t.orders.label(o.id, { mode: 'api' }), (e) => e.status === 409 && /force/.test(e.message));
    assert.equal(t.calls.labels.length, 1);

    // The paid service is gone from Shippo's answer: refuse instead of buying another one.
    t.shippo.override = [{ id: 'r-other', source: 'live', carrier: 'UPS', service: 'UPS Ground', serviceToken: 'ups_ground', estimatedDays: 3, days: '3 days', carrierCents: 900 }];
    await assert.rejects(t.orders.label(o.id, { mode: 'api', force: true }), (e) => e.status === 409 && /ups_ground/.test(e.message));
    assert.equal(t.calls.labels.length, 1);

    // The admin names the service: bought.
    await t.orders.label(o.id, { mode: 'api', force: true, serviceToken: 'ups_ground' });
    const saved = t.store.get(o.id);
    assert.equal(saved.shipment.trackingNumber, '9400TEST');
    assert.equal(saved.labelAttempt, null);
    await assert.rejects(t.orders.label(o.id, { mode: 'api', force: true }), (e) => e.status === 409);
  } finally { t.cleanup(); }
});

test('config refuses settings that would undercharge or mix test and real money', () => {
  const keep = { ...process.env };
  const run = (env) => {
    for (const k of Object.keys(process.env)) if (/^(MODE|CARD_|DESIGNS_|MIN_|MAX_|SHIPPING_|FLASH_|SHIPPO_|DATA_DIR|PUBLIC_|ADMIN_|SHIP_FROM|MAIL)/.test(k)) delete process.env[k];
    Object.assign(process.env, env);
    try { return loadConfig(); } finally { process.env = { ...keep }; }
  };
  assert.throws(() => run({ CARD_PRICE_USD: '0' }), /is not the default design's price/);
  assert.throws(() => run({ MAX_CARDS: '500' }), /MAX_CARDS/);
  assert.throws(() => run({ MAX_CARDS: '10.5' }), /MAX_CARDS/);
  assert.throws(() => run({ SHIPPING_BUFFER_PCT: '-20' }), /SHIPPING_BUFFER_PCT/);
  assert.throws(() => run({ MODE: 'test', FLASH_API_URL: 'https://api.flashapp.me/graphql' }), /production Flash/);
  assert.equal(run({ MODE: 'test', FLASH_API_URL: 'https://api.test.flashapp.me/graphql' }).mode, 'test');
  assert.throws(() => run({ MODE: 'live', FLASH_API_URL: 'https://api.flashapp.me/graphql', FLASH_WALLET_ID: 'w', SHIPPO_API_KEY: 'shippo_live_x', ADMIN_TOKEN: 'a', SHIPPO_WEBHOOK_TOKEN: 't', CARD_PRICE_USD: '10', CARD_PRICE_IS_PLACEHOLDER: '0', SHIP_FROM_IS_PLACEHOLDER: '0', MAIL_TRANSPORT: 'mailgun', PUBLIC_BASE_URL: 'https://getflash.io' }), /DATA_DIR.*MAILGUN/);
});

test('config: export exemption, and a long admin token in live', () => {
  const keep = { ...process.env };
  const run = (env) => {
    for (const k of Object.keys(process.env)) if (/^(MODE|CARD_|DESIGNS_|MIN_|MAX_|SHIPPING_|FLASH_|SHIPPO_|DATA_DIR|PUBLIC_|ADMIN_|SHIP_FROM|MAIL|CUSTOMS_)/.test(k)) delete process.env[k];
    Object.assign(process.env, env);
    try { return loadConfig(); } finally { process.env = { ...keep }; }
  };
  assert.throws(() => run({ CUSTOMS_EEL_PFC: 'NOEEI_30_37_x' }), /CUSTOMS_EEL_PFC/);
  assert.throws(() => run({ CUSTOMS_VALUE_PER_CARD_USD: '12.51' }), /\$2,500/); // 200 cards x $12.51
  assert.equal(run({ CUSTOMS_VALUE_PER_CARD_USD: '12.50' }).customs.eelPfc, 'NOEEI_30_37_a'); // exactly $2,500 is covered
  assert.equal(run({ CUSTOMS_VALUE_PER_CARD_USD: '20', MAX_CARDS: '100' }).maxCards, 100);
  const live = { MODE: 'live', DATA_DIR: '/tmp/x', FLASH_API_URL: 'https://api.flashapp.me/graphql', FLASH_WALLET_ID: 'w', SHIPPO_API_KEY: 'shippo_live_x', SHIPPO_WEBHOOK_TOKEN: 't', CARD_PRICE_USD: '10', CARD_PRICE_IS_PLACEHOLDER: '0', SHIP_FROM_IS_PLACEHOLDER: '0', SHIP_FROM_STREET1: '1 Test Way', SHIP_FROM_CITY: 'Sacramento', SHIP_FROM_STATE: 'CA', SHIP_FROM_ZIP: '95814', SHIP_FROM_PHONE: '+1 916 000 0000', MAIL_TRANSPORT: 'mailgun', MAILGUN_DOMAIN: 'mg.example', MAILGUN_API_KEY: 'k', PUBLIC_BASE_URL: 'https://getflash.io' };
  assert.throws(() => run({ ...live, ADMIN_TOKEN: 'short-token' }), /ADMIN_TOKEN \(32/);
  assert.equal(run({ ...live, ADMIN_TOKEN: 'x'.repeat(32) }).mode, 'live');
});

test('a failed Shippo address check never puts the address in the error', async () => {
  const http = await import('node:http');
  const srv = http.createServer((req, res) => { res.writeHead(422, { 'content-type': 'application/json' }); res.end('{"detail":"no"}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const { createShippo } = await import('../src/shippo.js');
    const s = createShippo({ shippo: { apiUrl: `http://127.0.0.1:${srv.address().port}`, apiKey: 'shippo_test_x', timeoutMs: 2000 } });
    await assert.rejects(s.validateAddress({ street1: '12 Hope Road', city: 'Kingston', country: 'GB', zip: 'SW1A 1AA' }), (e) => {
      assert.equal(e.message, 'Shippo GET /v2/addresses/validate failed with HTTP 422');
      return true;
    });
  } finally { srv.close(); }
});

test('payment checks skip orders from the other mode', async () => {
  const t = setup({ flashStatus: 'PAID' });
  try {
    const { o } = await quoteAndOrder(t);
    await t.store.update(o.id, (x) => { x.mode = 'live'; });
    await t.orders.sweep();
    await t.orders.refreshPayment(o.id, { force: true });
    assert.equal(t.calls.status, 0);
    assert.equal(t.store.get(o.id).paidAt, null);
  } finally { t.cleanup(); }
});

test('the organisation name is optional; when given it keeps its limits', async () => {
  const t = setup({ flashStatus: 'PAID' });
  try {
    const { o } = await quoteAndOrder(t, { organisation: '' });
    assert.equal(o.buyer.organisation, '');
    await t.orders.refreshPayment(o.id);
    const [owner, buyer] = t.calls.mail;
    assert.ok(!owner.text.includes('Organisation') && !owner.text.includes('undefined'), owner.text);
    assert.ok(owner.text.includes('Email: a@b.co\nCards: 10'), owner.text);
    assert.ok(buyer.text.includes('\nHi Ana Buyer,\n') && !buyer.text.includes('Hi ,') && !buyer.text.includes('undefined'), buyer.text);
    const view = t.orders.publicView(t.store.get(o.id));
    assert.equal(view.organisation, '');
    const missing = (await quoteAndOrder(t, { organisation: undefined })).o;
    assert.equal(missing.buyer.organisation, '');
    const long = (await quoteAndOrder(t, { organisation: ' Club\u0007Name ' + 'x'.repeat(200) })).o;
    assert.equal(long.buyer.organisation.length, 120);
    assert.ok(long.buyer.organisation.startsWith('Club Name x'));
  } finally { t.cleanup(); }
});
