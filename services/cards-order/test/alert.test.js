// The Discord alert for each paid order, with the network faked. Nothing is sent anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { alertText, createAlerter, isDiscordWebhook } from '../src/alert.js';
import { loadConfig } from '../src/config.js';
import { createOrders } from '../src/orders.js';
import { createStore } from '../src/store.js';

const HOOK = 'https://discord.com/api/webhooks/123456/not-a-real-token';
const ADDRESS = { name: 'Ana Buyer', street1: '1 Main St', city: 'Austin', state: 'TX', zip: '78701', country: 'US' };
const BUYER = { organisation: 'Acme Org', email: 'ana@buyer.example' };
const PRIVATE = ['Ana Buyer', 'ana@buyer.example', 'Acme Org', '1 Main St', 'Austin', '78701'];
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

// ok | fail (no connection) | 500 | slow (never answers; ends only when the timeout aborts it)
function fakeFetch(behaviour) {
  const fn = (url, opts) => {
    fn.calls.push({ url, opts, json: JSON.parse(opts.body) });
    fn.pending += 1;
    const done = (p) => p.finally(() => { fn.pending -= 1; });
    if (fn.behaviour === 'fail') return done(Promise.reject(new TypeError(`fetch failed for ${url}`)));
    if (fn.behaviour === '500') return done(Promise.resolve({ ok: false, status: 500 }));
    if (fn.behaviour === 'slow') return done(new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason))));
    return done(Promise.resolve({ ok: true, status: 204 }));
  };
  Object.assign(fn, { behaviour, calls: [], pending: 0 });
  return fn;
}

function setup({ mode = 'test', hook = HOOK, behaviour = 'ok', timeoutMs = 40 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-order-alert-'));
  const cfg = {
    mode, cardPriceCents: 500, minCards: 1, maxCards: 200, shippingBufferPct: 10, quoteTtlSec: 900, invoiceExpiryMin: 15,
    publicBaseUrl: 'http://localhost', mail: { to: 'card@example.com' }, alert: { discordWebhookUrl: hook },
  };
  const store = createStore(dir);
  const mail = [];
  const logs = [];
  const flash = {
    status: 'PENDING',
    async createInvoice() { return { paymentRequest: 'lnbc1test', paymentHash: 'h', satoshis: 100 }; },
    async paymentStatus() { return flash.status; },
    async satPrice() { return { base: 1, offset: 0 }; },
  };
  const shippo = {
    configured: true,
    async rates() { return { rates: [{ id: 'r1', source: 'live', carrier: 'USPS', service: 'USPS Ground Advantage', serviceToken: 'usps_ground_advantage', estimatedDays: 4, days: '4 days', carrierCents: 512 }], messages: [] }; },
  };
  const mailer = { name: 'test', async send(m) { mail.push(m); return { id: 'm' + mail.length }; } };
  const fetch = fakeFetch(behaviour);
  const log = (msg, extra) => logs.push([msg, extra]);
  const alerter = createAlerter({ cfg, fetch, log, timeoutMs, retryDelayMs: 1 });
  const orders = createOrders({ cfg, store, shippo, flash, mailer, log, deps: { alerter } });
  async function order(cards = 10) {
    const q = await orders.quote({ cards, address: ADDRESS });
    return orders.createOrder({ cards, address: ADDRESS, ...BUYER, quoteId: q.quoteId, rateId: q.rates[0].id });
  }
  return { store, flash, orders, mail, logs, fetch, order, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function assertPrivate(call) {
  const body = call.opts.body;
  for (const s of PRIVATE) assert.ok(!body.includes(s), `alert must not carry "${s}"`);
}

test('alert: a test order paid by simulation posts one [TEST] line, plain text, no pings', async () => {
  const t = setup();
  try {
    const o = await t.order();
    await t.orders.simulatePaid(o.id);
    await tick();
    assert.equal(t.fetch.calls.length, 1);
    const c = t.fetch.calls[0];
    assert.equal(c.url, HOOK);
    assert.equal(c.opts.method, 'POST');
    assert.deepEqual(Object.keys(c.json), ['content', 'allowed_mentions']);
    assert.equal(c.json.content, `[TEST] eCash Card order paid: ${o.id}, 10 cards to United States, USPS Ground Advantage, $56 total`);
    assert.deepEqual(c.json.allowed_mentions, { parse: [] });
    assertPrivate(c);
  } finally { t.cleanup(); }
});

test('alert: a live order paid through Flash posts once, without the TEST prefix, also after more checks', async () => {
  const t = setup({ mode: 'live' });
  try {
    const o = await t.order(1);
    t.flash.status = 'PAID';
    await t.orders.refreshPayment(o.id, { force: true });
    await t.orders.refreshPayment(o.id, { force: true });
    await tick();
    assert.equal(t.fetch.calls.length, 1);
    const c = t.fetch.calls[0];
    assert.match(c.json.content, new RegExp(`^eCash Card order paid: ${o.id}, 1 card to United States, USPS Ground Advantage, \\$\\d+ total$`));
    assertPrivate(c);
    assert.equal(t.store.get(o.id).status, 'paid');
  } finally { t.cleanup(); }
});

test('alert: a second simulated payment is refused and sends nothing more', async () => {
  const t = setup();
  try {
    const o = await t.order();
    await t.orders.simulatePaid(o.id);
    await assert.rejects(() => t.orders.simulatePaid(o.id), /paid/);
    await tick();
    assert.equal(t.fetch.calls.length, 1);
  } finally { t.cleanup(); }
});

for (const behaviour of ['fail', '500', 'slow']) {
  test(`alert: a ${behaviour} webhook leaves the order paid and both emails written`, async () => {
    const t = setup({ behaviour, timeoutMs: behaviour === 'slow' ? 200 : 40 });
    try {
      const o = await t.order();
      await t.orders.simulatePaid(o.id);
      const saved = t.store.get(o.id);
      assert.equal(saved.status, 'paid');
      assert.ok(saved.paidAt);
      assert.equal(t.mail.length, 2); // the owner's order email and the buyer's paid email
      assert.equal(saved.buyerEmails.paid.via, 'test');
      // The paid handling did not wait for the webhook.
      if (behaviour === 'slow') assert.equal(t.fetch.pending, 1);
      await tick(behaviour === 'slow' ? 300 : 50);
      assert.equal(t.fetch.calls.length, behaviour === 'slow' ? 1 : 2); // one retry at most, none after a timeout
      const failed = t.logs.filter(([m]) => m === 'paid alert failed');
      assert.equal(failed.length, 1);
      assert.ok(!JSON.stringify(t.logs).includes(new URL(HOOK).host), 'the webhook address is never logged');
      assert.equal(t.store.get(o.id).status, 'paid');
    } finally { t.cleanup(); }
  });
}

test('alert: no webhook address means no call', async () => {
  const t = setup({ hook: '' });
  try {
    const o = await t.order();
    await t.orders.simulatePaid(o.id);
    await tick();
    assert.equal(t.fetch.calls.length, 0);
    assert.equal(t.store.get(o.id).status, 'paid');
  } finally { t.cleanup(); }
});

test('alert: only Discord webhook addresses are accepted', () => {
  assert.ok(isDiscordWebhook(HOOK));
  assert.ok(isDiscordWebhook('https://discordapp.com/api/webhooks/1/abc'));
  for (const bad of ['', 'http://discord.com/api/webhooks/1/abc', 'https://discord.com/api/webhooks/', 'https://discord.com.evil.example/api/webhooks/1/a',
    'https://evil.example/api/webhooks/1/a', 'https://discord.com:8443/api/webhooks/1/a', 'https://discord.com/api/webhooksx/1/a',
    'https://discord.com/api/channels/1', `${HOOK}\n${HOOK}`]) {
    assert.equal(isDiscordWebhook(bad), false, bad);
  }
  // Even a hand-made config with another host posts nothing.
  const fetch = fakeFetch('ok');
  const a = createAlerter({ cfg: { mode: 'live', alert: { discordWebhookUrl: 'https://evil.example/api/webhooks/1/a' } }, fetch });
  assert.equal(a.enabled, false);
  return a.orderPaid({ id: 'x', cards: 1, address: { country: 'US' }, rate: { service: 's' }, totals: { totalCents: 100 } })
    .then((r) => { assert.equal(r, false); assert.equal(fetch.calls.length, 0); });
});

test('alert: text keeps control characters out of the service name', () => {
  const o = { id: 'ABC123', cards: 2, address: { country: 'JM' }, rate: { service: 'Fast\n@everyone' }, totals: { totalCents: 2550 } };
  assert.equal(alertText(o, 'live'), 'eCash Card order paid: ABC123, 2 cards to Jamaica, Fast @everyone, $25.50 total');
});

// ---- the setting ----

function runConfig(env) {
  const keep = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(MODE|CARD_|MIN_|MAX_|SHIPPING_|FLASH_|SHIPPO_|DATA_DIR|PUBLIC_|ADMIN_|SHIP_FROM|MAIL|ORDER_|SENDGRID_|MAILGUN_|CUSTOMS_|ADDRESS_|DISCORD_)/.test(k)) delete process.env[k];
  Object.assign(process.env, env);
  try { return loadConfig(); } finally { process.env = { ...keep }; }
}
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-order-alert-keys-'));
const write = (name, text) => { const p = path.join(keyDir, name); fs.writeFileSync(p, text); return p; };
const SG = write('sendgrid_key', 'SG.not-a-real-key\n');
const GOOD = write('good_hook', HOOK + '\n');
const BAD = write('bad_hook', 'https://evil.example/api/webhooks/1/secret-bad\n');
const EMPTY = write('empty_hook', '');
const LIVE = {
  MODE: 'live', DATA_DIR: '/tmp/x', PUBLIC_BASE_URL: 'https://getflash.io', ADMIN_TOKEN: 'x'.repeat(32),
  FLASH_API_URL: 'https://api.flashapp.me/graphql', FLASH_PAYEE_USERNAME: 'payee',
  SHIPPO_API_KEY: 'shippo_live_x', SHIPPO_WEBHOOK_TOKEN: 't', CARD_PRICE_USD: '10', CARD_PRICE_IS_PLACEHOLDER: '0',
  SHIP_FROM_STREET1: '1 Test Way', SHIP_FROM_CITY: 'Sacramento', SHIP_FROM_STATE: 'CA', SHIP_FROM_ZIP: '95814', SHIP_FROM_PHONE: '+1 916 000 0000', SHIP_FROM_IS_PLACEHOLDER: '0',
  MAIL_TRANSPORT: 'sendgrid', SENDGRID_API_KEY_FILE: SG, MAIL_FROM: 'noreply@getflash.io',
};

test('setting: a good file turns alerts on, and the address never shows in a dump of the config', () => {
  const cfg = runConfig({ ...LIVE, DISCORD_WEBHOOK_URL_FILE: GOOD });
  assert.equal(cfg.alert.state, 'on');
  assert.equal(cfg.alert.discordWebhookUrl, HOOK);
  assert.ok(!JSON.stringify(cfg).includes('not-a-real-token'));
});

test('setting: unset, missing or empty file means alerts off, no error', () => {
  for (const f of [undefined, path.join(keyDir, 'nope'), EMPTY]) {
    const cfg = runConfig({ ...LIVE, ...(f ? { DISCORD_WEBHOOK_URL_FILE: f } : {}) });
    assert.equal(cfg.alert.state, 'off');
    assert.equal(cfg.alert.discordWebhookUrl, '');
  }
});

test('setting: another address is refused in live and ignored in test, never echoed', () => {
  let err;
  try { runConfig({ ...LIVE, DISCORD_WEBHOOK_URL_FILE: BAD }); } catch (e) { err = e; }
  assert.match(err?.message || '', /DISCORD_WEBHOOK_URL_FILE/);
  assert.ok(!err.message.includes('evil.example') && !err.message.includes('secret-bad'));
  const cfg = runConfig({ MODE: 'test', DISCORD_WEBHOOK_URL_FILE: BAD });
  assert.match(cfg.alert.state, /^off \(/);
  assert.equal(cfg.alert.discordWebhookUrl, '');
  assert.ok(!JSON.stringify(cfg).includes('secret-bad'));
});
