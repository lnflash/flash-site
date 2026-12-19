// Money-path tests for an order whose invoice runs out before the order does: Flash's USD invoices live
// 60 seconds, the order can be paid for INVOICE_EXPIRY_MIN minutes, and the page asks for a fresh invoice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrders } from '../src/orders.js';
import { createStore } from '../src/store.js';
import { bolt11ExpiresAt } from '../src/flash.js';

const ADDRESS = { name: 'Ana Buyer', street1: '1 Main St', city: 'Austin', state: 'TX', zip: '78701', country: 'US' };

function setup({ invoiceExpiryMin = 15 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-renew-test-'));
  const cfg = {
    mode: 'test', cardPriceCents: 500, minCards: 1, maxCards: 200, shippingBufferPct: 10, quoteTtlSec: 900, invoiceExpiryMin,
    publicBaseUrl: 'http://localhost', mail: { to: 'card@example.com' },
  };
  const store = createStore(dir);
  const calls = { invoices: [], status: [], mail: [] };
  const status = new Map(); // paymentRequest -> PENDING | PAID | EXPIRED
  const flash = {
    status, down: false, slowMs: 0,
    async createInvoice(a) {
      calls.invoices.push(a);
      if (flash.slowMs) await new Promise((r) => setTimeout(r, flash.slowMs));
      const pr = 'lnbc1test' + calls.invoices.length;
      status.set(pr, 'PENDING');
      return { paymentRequest: pr, paymentHash: 'hash' + calls.invoices.length, satoshis: 100 + calls.invoices.length, expiresAt: new Date(Date.now() + 60_000) };
    },
    async paymentStatus(pr) {
      calls.status.push(pr);
      if (flash.down) throw new Error('down');
      return status.get(pr);
    },
    async satPrice() { return { base: 1, offset: 0 }; },
  };
  const shippo = { configured: true, async rates() { return { rates: [{ id: 'r1', source: 'live', carrier: 'USPS', service: 'USPS Ground Advantage', serviceToken: 'usps_ground_advantage', estimatedDays: 4, days: '4 days', carrierCents: 512 }], messages: [] }; } };
  const mailer = { name: 'test', async send(m) { calls.mail.push(m); return { id: 'm' + calls.mail.length }; } };
  const orders = createOrders({ cfg, store, shippo, flash, mailer });
  return { cfg, store, flash, orders, calls, status, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

async function order(t) {
  const q = await t.orders.quote({ cards: 1, address: ADDRESS });
  return t.orders.createOrder({ cards: 1, address: ADDRESS, email: 'a@b.co', quoteId: q.quoteId, rateId: q.rates[0].id });
}
const expire = (t, pr) => t.status.set(pr, 'EXPIRED');

test('bolt11ExpiresAt reads the timestamp and expiry of a real invoice', () => {
  // The 1-minute example from the BOLT11 spec: timestamp 1496314658, expiry 60.
  const pr = 'lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh';
  assert.equal(bolt11ExpiresAt(pr).getTime(), (1496314658 + 60) * 1000);
  assert.equal(bolt11ExpiresAt(pr.toUpperCase()).getTime(), (1496314658 + 60) * 1000);
  for (const bad of ['', null, 'lnbc1test1', 'lnurl1dp68gurn8ghj7', 'lnbc1' + 'b'.repeat(200)]) assert.equal(bolt11ExpiresAt(bad), null);
});

test('the order keeps the invoice\'s own expiry and a longer time to pay', async () => {
  const t = setup();
  try {
    const o = await order(t);
    const left = (iso) => Date.parse(iso) - Date.now();
    assert.ok(left(o.invoice.expiresAt) > 55_000 && left(o.invoice.expiresAt) <= 60_000);
    assert.ok(left(o.payUntil) > 14 * 60_000 && left(o.payUntil) <= 15 * 60_000);
    const v = t.orders.publicView(o);
    assert.equal(v.payment.expiresAt, o.invoice.expiresAt);
    assert.equal(v.payment.payUntil, o.payUntil);
    assert.equal(v.payment.renewable, false);
  } finally { t.cleanup(); }
});

test('an expired invoice is replaced for the same order, same total; nothing new while one is open', async () => {
  const t = setup();
  try {
    const o = await order(t);
    // Still open at Flash: asking changes nothing.
    await t.orders.renewInvoice(o.id);
    assert.equal(t.calls.invoices.length, 1);

    expire(t, 'lnbc1test1');
    await t.orders.refreshPayment(o.id, { force: true });
    let v = t.orders.publicView(t.store.get(o.id));
    assert.equal(v.payment.status, 'expired');
    assert.equal(v.payment.renewable, true);
    assert.equal(v.payment.paymentRequest, null);

    // Two tabs ask at once: one new invoice, and both see it.
    t.flash.slowMs = 20;
    await Promise.all([t.orders.renewInvoice(o.id), t.orders.renewInvoice(o.id)]);
    t.flash.slowMs = 0;
    const saved = t.store.get(o.id);
    assert.equal(t.calls.invoices.length, 2);
    assert.equal(t.calls.invoices[1].amountCents, o.totals.totalCents);
    assert.match(t.calls.invoices[1].memo, new RegExp(o.id));
    assert.equal(saved.id, o.id);
    assert.equal(saved.status, 'awaiting_payment');
    assert.equal(saved.invoice.paymentRequest, 'lnbc1test2');
    assert.equal(saved.invoice.satoshis, 102);
    assert.equal(saved.payUntil, o.payUntil);
    assert.deepEqual(saved.pastInvoices.map((p) => p.paymentRequest), ['lnbc1test1']);
    assert.equal(t.store.list().length, 1);
    v = t.orders.publicView(saved);
    assert.equal(v.payment.status, 'pending');
    assert.equal(v.payment.paymentRequest, 'lnbc1test2');
  } finally { t.cleanup(); }
});

test('a payment that landed before the refresh marks the order paid; no new invoice', async () => {
  const t = setup();
  try {
    const o = await order(t);
    t.status.set('lnbc1test1', 'PAID');
    await t.orders.renewInvoice(o.id);
    const saved = t.store.get(o.id);
    assert.equal(saved.status, 'paid');
    assert.equal(saved.paidInvoice, 'lnbc1test1');
    assert.equal(t.calls.invoices.length, 1);
    await t.orders.renewInvoice(o.id);
    assert.equal(t.calls.invoices.length, 1);
  } finally { t.cleanup(); }
});

test('Flash unreachable: no new invoice, the order is unchanged', async () => {
  const t = setup();
  try {
    const o = await order(t);
    expire(t, 'lnbc1test1');
    t.flash.down = true;
    await t.orders.renewInvoice(o.id);
    assert.equal(t.calls.invoices.length, 1);
    assert.equal(t.store.get(o.id).invoice.paymentRequest, 'lnbc1test1');
  } finally { t.cleanup(); }
});

test('a late payment on a replaced invoice still pays the order', async () => {
  const t = setup();
  try {
    const o = await order(t);
    expire(t, 'lnbc1test1');
    await t.orders.renewInvoice(o.id);
    assert.equal(t.store.get(o.id).invoice.paymentRequest, 'lnbc1test2');
    // The first invoice settles after Flash had called it expired.
    t.status.set('lnbc1test1', 'PAID');
    await t.store.update(o.id, (x) => { x.pastInvoices[0].checkedAt = new Date(Date.now() - 21_000).toISOString(); });
    await t.orders.sweep();
    const saved = t.store.get(o.id);
    assert.equal(saved.status, 'paid');
    assert.equal(saved.paidInvoice, 'lnbc1test1');
    assert.deepEqual(t.calls.mail.map((m) => m.to), ['card@example.com', 'a@b.co']);
    assert.match(t.calls.mail[0].text, /Payment hash: hash1\n/); // the packing email names the invoice that was paid
    // Paid: no further invoice.
    await t.orders.renewInvoice(o.id);
    assert.equal(t.calls.invoices.length, 2);
  } finally { t.cleanup(); }
});

test('a second payment on the same order is recorded and mailed to the owner once', async () => {
  const t = setup();
  try {
    const o = await order(t);
    expire(t, 'lnbc1test1');
    await t.orders.renewInvoice(o.id);
    t.status.set('lnbc1test2', 'PAID');
    await t.orders.refreshPayment(o.id, { force: true });
    assert.equal(t.store.get(o.id).paidInvoice, 'lnbc1test2');
    const mailsAfterPaid = t.calls.mail.length;

    t.status.set('lnbc1test1', 'PAID');
    await t.store.update(o.id, (x) => { x.pastInvoices[0].checkedAt = new Date(Date.now() - 21_000).toISOString(); });
    await t.orders.sweep();
    await t.orders.sweep();
    const saved = t.store.get(o.id);
    assert.equal(saved.status, 'paid');
    assert.equal(saved.notes.filter((n) => n.includes('SECOND PAYMENT')).length, 1);
    const extra = t.calls.mail.slice(mailsAfterPaid);
    assert.equal(extra.length, 1);
    assert.equal(extra[0].to, 'card@example.com');
    assert.match(extra[0].subject, /paid twice/);
  } finally { t.cleanup(); }
});

test('no fresh invoice after the time to pay, nor past the cap', async () => {
  const t = setup({ invoiceExpiryMin: 1 });
  try {
    const o = await order(t);
    // The cap: ceil(60 / 45) + 2 = 4 replacements.
    for (let i = 1; i <= 6; i += 1) { expire(t, 'lnbc1test' + t.calls.invoices.length); await t.orders.renewInvoice(o.id); }
    assert.equal(t.calls.invoices.length, 5);
    assert.equal(t.orders.publicView(t.store.get(o.id)).payment.renewable, false);

    const o2 = await order(t);
    const n = t.calls.invoices.length;
    expire(t, t.store.get(o2.id).invoice.paymentRequest);
    await t.store.update(o2.id, (x) => { x.payUntil = new Date(Date.now() - 1000).toISOString(); });
    await t.orders.refreshPayment(o2.id, { force: true });
    await t.orders.renewInvoice(o2.id);
    assert.equal(t.calls.invoices.length, n);
    const v = t.orders.publicView(t.store.get(o2.id));
    assert.equal(v.payment.status, 'expired');
    assert.equal(v.payment.renewable, false);
  } finally { t.cleanup(); }
});

test('an order from before this change (no payUntil) is never renewed', async () => {
  const t = setup();
  try {
    const o = await order(t);
    await t.store.update(o.id, (x) => { delete x.payUntil; delete x.pastInvoices; });
    expire(t, 'lnbc1test1');
    await t.orders.refreshPayment(o.id, { force: true });
    await t.orders.renewInvoice(o.id);
    assert.equal(t.calls.invoices.length, 1);
    assert.equal(t.orders.publicView(t.store.get(o.id)).payment.renewable, false);
  } finally { t.cleanup(); }
});

test('the last invoice, expired at Flash with nothing after it, is still asked about: a late payment pays the order', async () => {
  const t = setup();
  try {
    const o = await order(t);
    expire(t, o.invoice.paymentRequest);
    await t.orders.refreshPayment(o.id, { force: true });
    let x = t.store.get(o.id);
    assert.equal(x.status, 'expired');
    assert.equal(x.invoice.expiredBy, 'flash');
    // The buyer left: no fresh invoice was asked for. The payment settles a little later.
    t.status.set(o.invoice.paymentRequest, 'PAID');
    await t.store.update(o.id, (y) => { y.invoice.checkedAt = new Date(Date.now() - 30_000).toISOString(); });
    await t.orders.refreshPayment(o.id);
    x = t.store.get(o.id);
    assert.ok(x.paidAt);
    assert.equal(x.paidInvoice, o.invoice.paymentRequest);
    assert.equal(t.calls.invoices.length, 1);
  } finally { t.cleanup(); }
});

test('the last invoice stops being asked about ten minutes after it ran out', async () => {
  const t = setup();
  try {
    const o = await order(t);
    expire(t, o.invoice.paymentRequest);
    await t.orders.refreshPayment(o.id, { force: true });
    await t.store.update(o.id, (y) => { y.payUntil = y.invoice.expiresAt = new Date(Date.now() - 11 * 60_000).toISOString(); y.invoice.checkedAt = new Date(Date.now() - 5 * 60_000).toISOString(); });
    const before = t.calls.status.length;
    await t.orders.refreshPayment(o.id);
    assert.equal(t.calls.status.length, before);
  } finally { t.cleanup(); }
});

test('the buyer\'s view carries the service\'s clock', async () => {
  const t = setup();
  try {
    const o = await order(t);
    const v = t.orders.publicView(o);
    assert.ok(Math.abs(Date.parse(v.payment.now) - Date.now()) < 2000);
  } finally { t.cleanup(); }
});
