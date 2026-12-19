// The card design catalog: the file's rules, and that a card's price only ever comes from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';
import { createOrders } from '../src/orders.js';
import { createStore } from '../src/store.js';
import { loadConfig, reloadCatalog } from '../src/config.js';
import { loadCatalog, validateCatalog } from '../src/designs.js';
import { paidEmail } from '../src/emails.js';

const ADDRESS = { name: 'Ana Buyer', street1: '1 Main St', city: 'Austin', state: 'TX', zip: '78701', country: 'US' };
const IMG = '/assets/cards/a.jpg';
const one = (over = {}) => ({ id: 'hummingbird', name: 'Hummingbird', image: IMG, priceCents: 1000, available: true, ...over });
const file = (designs, defaultDesign = designs[0]?.id) => ({ defaultDesign, designs });
const TWO = file([one(), one({ id: 'doctor-bird', name: 'Doctor Bird', image: '/assets/cards/b.jpg', imageWebp: '/assets/cards/b.webp', priceCents: 1500 }), one({ id: 'retired', name: 'Retired', priceCents: 700, available: false })]);

function setup(catalog = TWO, { http = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-designs-test-'));
  const cfg = {
    mode: 'test', minCards: 1, maxCards: 200, shippingBufferPct: 10, quoteTtlSec: 900, invoiceExpiryMin: 15, trustProxy: false, adminToken: 'admin-test-token-0123456789',
    publicBaseUrl: 'http://localhost', addressValidation: false, mail: { to: 'card@example.com', replyTo: 'card@getflash.io' },
    shippo: { webhookHmacSecret: '', webhookToken: 'wh', webhookToleranceSec: 300 },
    catalog: validateCatalog(catalog),
    get cardPriceCents() { return this.catalog.byId.get(this.catalog.defaultDesign).priceCents; },
  };
  const store = createStore(dir);
  const calls = { invoices: [], mail: [] };
  const flash = {
    status: 'PENDING',
    async createInvoice(a) { calls.invoices.push(a); return { paymentRequest: 'lnbc1test' + calls.invoices.length, paymentHash: 'h' + calls.invoices.length, satoshis: 100 }; },
    async paymentStatus() { return flash.status; },
    async satPrice() { return { base: 1, offset: 0 }; },
  };
  const shippo = { configured: true, async rates() { return { rates: [{ id: 'r1', source: 'live', carrier: 'USPS', service: 'USPS Ground Advantage', serviceToken: 'usps_ground_advantage', estimatedDays: 4, days: '4 days', carrierCents: 512 }], messages: [] }; } };
  const mailer = { name: 'test', async send(m) { calls.mail.push(m); return { id: 'm' }; } };
  const t = { cfg, store, flash, calls, dir };
  if (http) {
    t.app = createApp(cfg, { store, shippo, flash, mailer, log: () => {} });
    t.orders = t.app.orders;
    t.listen = async () => {
      await new Promise((r) => t.app.server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${t.app.server.address().port}/api/cards`;
      t.call = async (method, p, body, token) => {
        const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json() };
      };
    };
  } else {
    t.orders = createOrders({ cfg, store, shippo, flash, mailer });
  }
  t.cleanup = () => { t.app?.server.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return t;
}
const order = (t, q, extra = {}, cards = 10) => t.orders.createOrder({ cards, address: ADDRESS, organisation: 'Org', email: 'a@b.co', quoteId: q.quoteId, rateId: q.rates[0].id, ...extra });
const rejects = async (p, status, field) => {
  await assert.rejects(p, (e) => { assert.equal(e.status, status); if (field) assert.ok(e.fields[field], `fields.${field}`); return true; });
};

// ---------- the file ----------

test('the catalog that ships is valid: one design, $10, artwork on disk', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const c = loadCatalog(path.join(here, '..', 'designs.json'));
  assert.equal(c.designs.length, 1);
  assert.equal(c.byId.get(c.defaultDesign).priceCents, 1000);
  for (const d of c.designs) for (const p of [d.image, d.imageWebp].filter(Boolean)) assert.ok(fs.existsSync(path.join(here, '..', '..', '..', p)), p);
});

test('a bad catalog is refused, with the fault named', () => {
  const bad = (raw, re) => assert.throws(() => validateCatalog(raw), re);
  assert.equal(validateCatalog(TWO).designs.length, 3);
  bad(null, /must be an object/);
  bad([], /must be an object/);
  bad({ defaultDesign: 'a', designs: [] }, /at least one/);
  bad({ ...file([one()]), extra: 1 }, /unknown key "extra"/);
  bad(file([one(), one()]), /listed twice/);                                   // duplicate ids
  for (const id of ['Hummingbird', 'a b', '', 'a_b', 'x'.repeat(41), '../x', 7, null]) bad(file([one({ id })], 'hummingbird'), /"id" must be/); // bad slug
  bad(file([one()], 'nope'), /"defaultDesign" must be the id/);                // missing default
  bad({ designs: [one()] }, /"defaultDesign" must be the id/);
  bad(file([one({ available: false })]), /must be available/);                 // default unavailable
  for (const image of ['https://evil.example/assets/a.jpg', '//evil.example/assets/a.jpg', '/img/a.jpg', 'assets/a.jpg', '/assets/../secret.jpg', '/assets/a/../../b.jpg', '/assets//a.jpg', '/assets/a.png', '/assets/a.jpeg', '/assets/a.jpg?x=1', '/assets/a b.jpg', '/assets/a.jpg\n', '', null, 5]) {
    bad(file([one({ image })]), /"image" must be a \.jpg path on this site under \/assets\//);
  }
  bad(file([one({ imageWebp: '/assets/a.jpg' })]), /"imageWebp" must be a \.webp path/);
  bad(file([one({ imageWebp: 'https://evil.example/a.webp' })]), /"imageWebp"/);
  for (const priceCents of [0, -1000, 10.5, '1000', null, undefined, NaN, Infinity]) bad(file([one({ priceCents })]), /"priceCents" must be a whole number of cents/);
  bad(file([one({ priceCents: 10 })]), /outside 100 to 100000/);               // dollars typed for cents
  bad(file([one({ priceCents: 1_000_000 })]), /outside 100 to 100000/);
  for (const available of ['true', 1, null, undefined]) bad(file([one({ available })]), /"available" must be true or false/);
  for (const name of ['', ' x', 'x'.repeat(61), 'a<b>', 'a\nb', 5]) bad(file([one({ name })]), /"name" must be/);
  bad(file([one({ price: 500 })]), /unknown key "price"/);                     // a typo must not be ignored
  bad(file([one(), 'x']), /design 2 must be an object/);
});

test('a file that is missing or not JSON stops the start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-designs-file-'));
  try {
    assert.throws(() => loadCatalog(path.join(dir, 'none.json')), /cannot be read/);
    fs.writeFileSync(path.join(dir, 'bad.json'), '{ "designs": [');
    assert.throws(() => loadCatalog(path.join(dir, 'bad.json')), /not valid JSON/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('config: the service starts on the catalog, refuses a bad one, and a reload keeps the old one when the new is bad', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-designs-cfg-'));
  const f = path.join(dir, 'designs.json');
  const keep = { ...process.env };
  const run = (env) => {
    for (const k of Object.keys(process.env)) if (/^(MODE|CARD_|DESIGNS_|MIN_|MAX_|SHIPPING_|FLASH_|SHIPPO_|DATA_DIR|PUBLIC_|ADMIN_|SHIP_FROM|MAIL|CUSTOMS_)/.test(k)) delete process.env[k];
    Object.assign(process.env, env);
    return loadConfig();
  };
  try {
    fs.writeFileSync(f, JSON.stringify(TWO));
    const cfg = run({ DESIGNS_FILE: f });
    assert.equal(cfg.cardPriceCents, 1000);
    assert.equal(cfg.catalog.designs.length, 3);
    // A new design and a new price, without a restart.
    fs.writeFileSync(f, JSON.stringify(file([one({ priceCents: 800 }), one({ id: 'new-one', name: 'New One' })])));
    reloadCatalog(cfg);
    assert.equal(cfg.cardPriceCents, 800);
    assert.ok(cfg.catalog.byId.has('new-one'));
    // A bad file: the reload throws and the catalog in force is untouched.
    fs.writeFileSync(f, JSON.stringify(file([one({ priceCents: 0 })])));
    assert.throws(() => reloadCatalog(cfg), /priceCents/);
    assert.equal(cfg.cardPriceCents, 800);
    assert.throws(() => run({ DESIGNS_FILE: f }), /priceCents/);
    assert.throws(() => run({ DESIGNS_FILE: path.join(dir, 'none.json') }), /cannot be read/);
    // CARD_PRICE_USD may stay in an env file only while it agrees with the catalog, at start and on reload.
    fs.writeFileSync(f, JSON.stringify(TWO));
    assert.throws(() => run({ DESIGNS_FILE: f, CARD_PRICE_USD: '5.00' }), /CARD_PRICE_USD \(5\.00\) is not the default design's price/);
    const agreed = run({ DESIGNS_FILE: f, CARD_PRICE_USD: '10' });
    fs.writeFileSync(f, JSON.stringify(file([one({ priceCents: 800 })])));
    assert.throws(() => reloadCatalog(agreed), /CARD_PRICE_USD/);
    assert.equal(agreed.cardPriceCents, 1000);
  } finally { process.env = { ...keep }; fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- quotes ----------

test('a quote with no design is for the default design at its price', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 10, address: ADDRESS });
    assert.deepEqual(q.design, { id: 'hummingbird', name: 'Hummingbird' });
    assert.equal(q.cardPriceCents, 1000);
    assert.equal(q.cardsCents, 10_000);
    assert.equal(q.rates[0].totalCents, 10_000 + 600);
    const early = await t.orders.quote({ cards: 10, address: { country: 'US' } });
    assert.equal(early.complete, false);
    assert.deepEqual(early.design, { id: 'hummingbird', name: 'Hummingbird' });
  } finally { t.cleanup(); }
});

test('a quote for a named design carries that design\'s price, early estimate included', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 10, address: ADDRESS, design: 'doctor-bird' });
    assert.deepEqual(q.design, { id: 'doctor-bird', name: 'Doctor Bird' });
    assert.equal(q.cardPriceCents, 1500);
    assert.equal(q.rates[0].totalCents, 15_000 + 600);
    const early = await t.orders.quote({ cards: 10, address: { country: 'US' }, design: 'doctor-bird', cardPriceCents: 1, priceCents: 1 });
    assert.equal(early.cardPriceCents, 1500);
    assert.equal(early.cardsCents, 15_000);
  } finally { t.cleanup(); }
});

test('a design that is unknown, unavailable or not an id is refused with fields.design', async () => {
  const t = setup();
  try {
    for (const design of ['nope', 'retired', 'Hummingbird', '__proto__', 'constructor', 'toString', 7, true, {}, ['hummingbird'], { id: 'hummingbird' }, 'x'.repeat(500), ' hummingbird']) {
      await rejects(t.orders.quote({ cards: 10, address: ADDRESS, design }), 400, 'design');
      await rejects(t.orders.quote({ cards: 10, address: { country: 'US' }, design }), 400, 'design');
    }
    const q = await t.orders.quote({ cards: 10, address: ADDRESS });
    for (const design of ['nope', 'retired', 7, {}, '__proto__']) await rejects(order(t, q, { design }), 400, 'design');
    assert.equal(t.calls.invoices.length, 0);
  } finally { t.cleanup(); }
});

// ---------- orders ----------

test('the invoice is for the catalog price of the quoted design; prices sent by the page are ignored', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 10, address: ADDRESS, design: 'doctor-bird' });
    const o = await order(t, q, { design: 'doctor-bird', priceCents: 1, cardPriceCents: 1, totalCents: 1, amountCents: 1, totals: { totalCents: 1 }, designPriceCents: 1 });
    assert.deepEqual(o.design, { id: 'doctor-bird', name: 'Doctor Bird', priceCents: 1500 });
    assert.deepEqual(o.totals, { cards: 10, cardPriceCents: 1500, cardsCents: 15_000, shippingCents: 600, totalCents: 15_600 });
    assert.equal(t.calls.invoices[0].amountCents, 15_600);
  } finally { t.cleanup(); }
});

test('an order with no design is the default design', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 10, address: ADDRESS });
    const o = await order(t, q);
    assert.equal(o.design.id, 'hummingbird');
    assert.equal(t.calls.invoices[0].amountCents, 10_600);
  } finally { t.cleanup(); }
});

test('an order whose design differs from its quote is refused (409) and no invoice is made', async () => {
  const t = setup();
  try {
    // Quoted the cheaper design, ordering the dearer one, and the other way round.
    const cheap = await t.orders.quote({ cards: 10, address: ADDRESS });
    await rejects(order(t, cheap, { design: 'doctor-bird' }), 409);
    const dear = await t.orders.quote({ cards: 10, address: ADDRESS, design: 'doctor-bird' });
    await rejects(order(t, dear, { design: 'hummingbird' }), 409);
    await rejects(order(t, dear), 409); // no design means the default, which is not the quoted one
    assert.equal(t.calls.invoices.length, 0);
    // The quote is still good for its own design.
    assert.equal((await order(t, dear, { design: 'doctor-bird' })).totals.totalCents, 15_600);
  } finally { t.cleanup(); }
});

test('a price changed in the catalog after the quote: the order is refused (409), never charged at the old or a mixed price', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 10, address: ADDRESS, design: 'doctor-bird' });
    t.cfg.catalog = validateCatalog(file([one(), one({ id: 'doctor-bird', name: 'Doctor Bird', priceCents: 2000 })]));
    await rejects(order(t, q, { design: 'doctor-bird' }), 409);
    assert.equal(t.calls.invoices.length, 0);
    assert.equal(t.orders._quotes.has(q.quoteId), false); // the stale quote is gone, it cannot be tried again
    const q2 = await t.orders.quote({ cards: 10, address: ADDRESS, design: 'doctor-bird' });
    assert.equal((await order(t, q2, { design: 'doctor-bird' })).totals.totalCents, 20_600);
    // Withdrawn after the quote: refused as not available.
    const q3 = await t.orders.quote({ cards: 10, address: ADDRESS, design: 'doctor-bird' });
    t.cfg.catalog = validateCatalog(file([one(), one({ id: 'doctor-bird', name: 'Doctor Bird', priceCents: 2000, available: false })]));
    await rejects(order(t, q3, { design: 'doctor-bird' }), 400, 'design');
  } finally { t.cleanup(); }
});

test('a fresh invoice keeps the order\'s design and price after the catalog changes', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 10, address: ADDRESS, design: 'doctor-bird' });
    const o = await order(t, q, { design: 'doctor-bird' });
    // The design is repriced, renamed and withdrawn; the default changes price too.
    t.cfg.catalog = validateCatalog(file([one({ priceCents: 300 }), one({ id: 'doctor-bird', name: 'Renamed', priceCents: 9900, available: false })]));
    t.flash.status = 'EXPIRED';
    await t.orders.refreshPayment(o.id, { force: true });
    await t.orders.renewInvoice(o.id);
    const saved = t.store.get(o.id);
    assert.equal(saved.pastInvoices.length, 1);
    assert.equal(t.calls.invoices.length, 2);
    assert.equal(t.calls.invoices[1].amountCents, 15_600);
    assert.deepEqual(saved.design, { id: 'doctor-bird', name: 'Doctor Bird', priceCents: 1500 });
    assert.equal(saved.totals.cardPriceCents, 1500);
    const v = t.orders.publicView(saved);
    assert.deepEqual(v.design, { id: 'doctor-bird', name: 'Doctor Bird' });
    assert.equal(v.totals.totalCents, 15_600);
  } finally { t.cleanup(); }
});

test('an order from before designs keeps working: default design by name, its own price, never repriced', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 10, address: ADDRESS });
    const o = await order(t, q);
    // As it was written before this change: no design, and the price then was $5.
    await t.store.update(o.id, (x) => { delete x.design; x.totals = { cards: 10, cardPriceCents: 500, cardsCents: 5000, shippingCents: 600, totalCents: 5600 }; });
    const old = t.store.get(o.id);
    // The default design changes afterwards (and the first design is renamed): the old order is still the
    // first card, so nobody is told to pack other artwork.
    t.cfg.catalog = validateCatalog(file([one({ name: 'Renamed', priceCents: 2500 }), one({ id: 'doctor-bird', name: 'Doctor Bird', priceCents: 1500 })], 'doctor-bird'));
    const v = t.orders.publicView(old);
    assert.deepEqual(v.design, { id: 'hummingbird', name: 'Hummingbird' });
    assert.equal(v.totals.cardPriceCents, 500);
    assert.equal(v.totals.totalCents, 5600);
    assert.equal(t.orders.adminRow(old).design, 'Hummingbird');
    assert.deepEqual(t.orders.adminView(old).design, { id: 'hummingbird', name: 'Hummingbird', priceCents: 500 });
    t.flash.status = 'EXPIRED';
    await t.orders.refreshPayment(o.id, { force: true });
    await t.orders.renewInvoice(o.id);
    assert.equal(t.calls.invoices.at(-1).amountCents, 5600);
    t.flash.status = 'PAID';
    await t.orders.refreshPayment(o.id, { force: true });
    assert.equal(t.store.get(o.id).status, 'paid');
    assert.match(t.calls.mail.find((m) => m.to === 'card@example.com').text, /Design: Hummingbird/);
  } finally { t.cleanup(); }
});

test('the packing email, the buyer\'s paid email and the admin list name the design', async () => {
  const t = setup();
  try {
    const q = await t.orders.quote({ cards: 10, address: ADDRESS, design: 'doctor-bird' });
    const o = await order(t, q, { design: 'doctor-bird' });
    t.flash.status = 'PAID';
    await t.orders.refreshPayment(o.id, { force: true });
    const saved = t.store.get(o.id);
    const packing = t.calls.mail.find((m) => m.to === 'card@example.com');
    assert.match(packing.text, /Design: Doctor Bird/);
    assert.match(packing.text, /10 x \$15\)/);
    const buyer = t.calls.mail.find((m) => m.to === 'a@b.co');
    assert.match(buyer.text, /Design: Doctor Bird/);
    assert.match(buyer.html, /Doctor Bird/);
    assert.match(paidEmail(saved, t.cfg).text, /Design: Doctor Bird/);
    assert.equal(t.orders.adminRow(saved).design, 'Doctor Bird');
  } finally { t.cleanup(); }
});

// ---------- over HTTP ----------

test('HTTP: /config lists the designs; quote, order and order page carry the design; bad designs answer 400 and 409', async () => {
  const t = setup(TWO, { http: true });
  await t.listen();
  try {
    const cfg = (await t.call('GET', '/config')).body;
    assert.equal(cfg.defaultDesign, 'hummingbird');
    assert.equal(cfg.cardPriceCents, 1000);
    assert.deepEqual(cfg.designs, [
      { id: 'hummingbird', name: 'Hummingbird', image: IMG, priceCents: 1000, available: true },
      { id: 'doctor-bird', name: 'Doctor Bird', image: '/assets/cards/b.jpg', imageWebp: '/assets/cards/b.webp', priceCents: 1500, available: true },
      { id: 'retired', name: 'Retired', image: IMG, priceCents: 700, available: false },
    ]);
    const badQ = await t.call('POST', '/quote', { cards: 10, address: ADDRESS, design: 'retired' });
    assert.equal(badQ.status, 400);
    assert.ok(badQ.body.fields.design);
    const q = (await t.call('POST', '/quote', { cards: 10, address: ADDRESS, design: 'doctor-bird' })).body;
    assert.deepEqual(q.design, { id: 'doctor-bird', name: 'Doctor Bird' });
    const body = { cards: 10, address: ADDRESS, organisation: 'Org', email: 'a@b.co', quoteId: q.quoteId, rateId: q.rates[0].id };
    const unknown = await t.call('POST', '/orders', { ...body, design: 'nope' });
    assert.equal(unknown.status, 400);
    assert.ok(unknown.body.fields.design);
    assert.equal((await t.call('POST', '/orders', { ...body, design: 'hummingbird' })).status, 409);
    const made = await t.call('POST', '/orders', { ...body, design: 'doctor-bird', cardPriceCents: 1 });
    assert.equal(made.status, 201);
    assert.deepEqual(made.body.design, { id: 'doctor-bird', name: 'Doctor Bird' });
    const page = (await t.call('GET', `/orders/${made.body.id}`)).body;
    assert.deepEqual(page.design, { id: 'doctor-bird', name: 'Doctor Bird' });
    assert.equal(page.totals.cardPriceCents, 1500);
    assert.equal(page.totals.totalCents, 15_600);
    const list = (await t.call('GET', '/admin/orders', null, t.cfg.adminToken)).body;
    assert.equal(list[0].design, 'Doctor Bird');
    // An older page: no design anywhere, the default design at its price.
    const q0 = (await t.call('POST', '/quote', { cards: 2, address: ADDRESS })).body;
    const old = await t.call('POST', '/orders', { cards: 2, address: ADDRESS, organisation: '', email: 'a@b.co', quoteId: q0.quoteId, rateId: q0.rates[0].id });
    assert.equal(old.status, 201);
    assert.equal(old.body.totals.cardPriceCents, 1000);
    assert.equal(old.body.design.id, 'hummingbird');
  } finally { t.cleanup(); }
});

test('a service with no catalog and no price refuses to quote rather than invoice a non-number', async () => {
  const t = setup();
  try {
    delete t.cfg.catalog;
    Object.defineProperty(t.cfg, 'cardPriceCents', { value: undefined });
    await assert.rejects(t.orders.quote({ cards: 10, address: ADDRESS }), /No card designs/);
    assert.equal(t.calls.invoices.length, 0);
  } finally { t.cleanup(); }
});
