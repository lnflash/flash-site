// Go-live settings: SendGrid mail, the Flash PROD payee, the address-check caps, the price and ship-from guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createAddressLimits } from '../src/address-limits.js';
import { loadConfig, parseMailbox } from '../src/config.js';
import { createMailer, sendgridBody } from '../src/mailer.js';
import { createOrders } from '../src/orders.js';
import { createStore } from '../src/store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cards-order-live-'));

// ---- address-check caps ----

test('caps: per IP per hour, then the hour rolls over', () => {
  const dir = tmp();
  let t = Date.parse('2026-12-02T10:00:00Z');
  const logs = [];
  try {
    const l = createAddressLimits({ dataDir: dir, perIpHour: 3, dailyCap: 100, now: () => t, log: (m, x) => logs.push([m, x]) });
    for (let i = 0; i < 3; i++) assert.equal(l.take('1.1.1.1').ok, true);
    assert.deepEqual(l.take('1.1.1.1'), { ok: false, reason: 'ip' });
    assert.equal(l.take('2.2.2.2').ok, true); // another address has its own count
    t += 3600_000;
    assert.equal(l.take('1.1.1.1').ok, true);
    // Logged once, counts only: no IP anywhere in the log.
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0][1], { count: 3, cap: 3 });
    assert.ok(!JSON.stringify(logs).includes('1.1.1.1'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('caps: the daily cap is global, survives a restart, and resets on the next UTC day', () => {
  const dir = tmp();
  let t = Date.parse('2026-12-02T23:00:00Z');
  try {
    const a = createAddressLimits({ dataDir: dir, perIpHour: 100, dailyCap: 3, now: () => t });
    assert.equal(a.take('1.1.1.1').ok, true);
    assert.equal(a.take('2.2.2.2').ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'address-checks.json'), 'utf8')), { day: '2026-12-02', count: 2 });
    const b = createAddressLimits({ dataDir: dir, perIpHour: 100, dailyCap: 3, now: () => t }); // restart
    assert.equal(b.count(), 2);
    assert.equal(b.take('3.3.3.3').ok, true);
    assert.deepEqual(b.take('4.4.4.4'), { ok: false, reason: 'daily' });
    t = Date.parse('2026-12-03T00:00:01Z');
    assert.equal(b.take('4.4.4.4').ok, true);
    assert.equal(b.count(), 1);
    // A file from an earlier day starts the new day at zero.
    const c = createAddressLimits({ dataDir: dir, perIpHour: 100, dailyCap: 3, now: () => Date.parse('2026-12-05T08:00:00Z') });
    assert.equal(c.count(), 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('caps: a cap of 0 makes no calls', () => {
  const dir = tmp();
  try {
    const l = createAddressLimits({ dataDir: dir, perIpHour: 10, dailyCap: 0 });
    assert.equal(l.take('1.1.1.1').ok, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function checkSetup({ perIpHour = 10, dailyCap = 100 } = {}) {
  const dir = tmp();
  const cfg = {
    mode: 'test', dataDir: dir, cardPriceCents: 1000, minCards: 1, maxCards: 200, shippingBufferPct: 10, quoteTtlSec: 900, invoiceExpiryMin: 15,
    publicBaseUrl: 'http://localhost', mail: { to: 'card@example.com' }, addressValidation: true,
    addressCheckPerIpHour: perIpHour, addressCheckDailyCap: dailyCap,
  };
  const calls = { validate: 0 };
  const shippo = {
    configured: true,
    async rates() { return { rates: [{ id: 'r1', source: 'live', carrier: 'USPS', service: 'USPS Ground Advantage', estimatedDays: 4, days: '4 days', carrierCents: 500 }], messages: [] }; },
    async validateAddress() { calls.validate += 1; return { analysis: { validation_result: { value: 'valid' } } }; },
  };
  const logs = [];
  const orders = createOrders({ cfg, store: createStore(dir), shippo, flash: { async satPrice() { return { base: 1, offset: 0 }; } }, mailer: {}, log: (m, x) => logs.push([m, x]) });
  return { orders, calls, logs, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const addr = (street1 = '1 Main St') => ({ name: 'Ana Buyer', street1, city: 'Austin', state: 'TX', zip: '78701', country: 'US' });

test('address check: only for a live quote of the same address, once per normalised address per quote', async () => {
  const t = checkSetup();
  try {
    assert.deepEqual(await t.orders.checkAddress({ address: addr() }, { ip: 'a' }), { status: 'skipped', reason: 'quote' });
    const q = await t.orders.quote({ cards: 5, address: addr() });
    assert.deepEqual(await t.orders.checkAddress({ address: addr('2 Other St'), quoteId: q.quoteId }, { ip: 'a' }), { status: 'skipped', reason: 'quote' });
    assert.equal(t.calls.validate, 0);
    assert.equal((await t.orders.checkAddress({ address: addr(), quoteId: q.quoteId }, { ip: 'a' })).status, 'valid');
    assert.equal((await t.orders.checkAddress({ address: addr(), quoteId: q.quoteId }, { ip: 'a' })).status, 'valid');
    assert.equal(t.calls.validate, 1);
    // Same address in another case and spacing, on a new quote: the normalised key hits the cache.
    const q2 = await t.orders.quote({ cards: 5, address: addr('1  MAIN st.') });
    assert.equal((await t.orders.checkAddress({ address: addr('1  MAIN st.'), quoteId: q2.quoteId }, { ip: 'b' })).status, 'valid');
    assert.equal(t.calls.validate, 1);
  } finally { t.cleanup(); }
});

test('address check: at a cap it is skipped, never refused, and only counts are logged', async () => {
  const t = checkSetup({ perIpHour: 2, dailyCap: 3 });
  try {
    const run = async (street, ip) => {
      const q = await t.orders.quote({ cards: 5, address: addr(street) });
      return t.orders.checkAddress({ address: addr(street), quoteId: q.quoteId }, { ip });
    };
    assert.equal((await run('1 A St', 'ip1')).status, 'valid');
    assert.equal((await run('2 A St', 'ip1')).status, 'valid');
    assert.deepEqual(await run('3 A St', 'ip1'), { status: 'skipped', reason: 'limit' }); // per IP per hour
    assert.equal((await run('4 A St', 'ip2')).status, 'valid');
    assert.deepEqual(await run('5 A St', 'ip3'), { status: 'skipped', reason: 'limit' }); // daily, all IPs
    assert.equal(t.calls.validate, 3);
    // A quote made while capped can still become an order: the cap only skips the check.
    const q = await t.orders.quote({ cards: 5, address: addr('5 A St') });
    assert.ok(q.quoteId);
    const text = JSON.stringify(t.logs);
    for (const s of ['ip1', 'ip2', 'ip3', 'A St', 'Austin']) assert.ok(!text.includes(s), s);
  } finally { t.cleanup(); }
});

// ---- SendGrid ----

test('SendGrid body: from, reply-to, text before html, every kind of tracking off', () => {
  const b = sendgridBody('Flashcard <noreply@getflash.io>', { to: 'club@example.com', subject: 'S', text: 'T', html: '<p>H</p>', replyTo: 'card@getflash.io' });
  assert.deepEqual(b.personalizations, [{ to: [{ email: 'club@example.com' }] }]);
  assert.deepEqual(b.from, { email: 'noreply@getflash.io', name: 'Flashcard' });
  assert.deepEqual(b.reply_to, { email: 'card@getflash.io' });
  assert.deepEqual(b.content.map((c) => c.type), ['text/plain', 'text/html']);
  assert.deepEqual(b.tracking_settings, { click_tracking: { enable: false, enable_text: false }, open_tracking: { enable: false }, subscription_tracking: { enable: false } });
  assert.deepEqual(sendgridBody('noreply@getflash.io', { to: 'a@b.co', subject: 'S', text: 'T' }).content, [{ type: 'text/plain', value: 'T' }]);
  assert.deepEqual(parseMailbox('noreply@getflash.io'), { email: 'noreply@getflash.io' });
  assert.equal(parseMailbox('not an address'), null);
});

test('SendGrid transport: posts to v3 mail/send with the key, reply-to from config, id from the header', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(seen.length === 1 ? 202 : 401, { 'x-message-id': 'msg-1' });
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const mailer = createMailer({ mail: { transport: 'sendgrid', from: 'Flashcard <noreply@getflash.io>', replyTo: 'card@getflash.io', sendgridApiKey: 'SG.fake', sendgridApiUrl: `http://127.0.0.1:${srv.address().port}` } });
    assert.deepEqual(await mailer.send({ to: 'card@getflash.io', subject: 'Order', text: 'Pack it' }), { id: 'msg-1' });
    assert.equal(seen[0].url, '/v3/mail/send');
    assert.equal(seen[0].auth, 'Bearer SG.fake');
    assert.deepEqual(seen[0].body.reply_to, { email: 'card@getflash.io' }); // the owner's order email too
    await assert.rejects(mailer.send({ to: 'a@b.co', subject: 'x', text: 'y' }), (e) => e.message === 'SendGrid answered HTTP 401' && !e.message.includes('SG.'));
  } finally { srv.close(); }
});

// ---- the live guard ----

function runConfig(env) {
  const keep = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(MODE|CARD_|DESIGNS_|MIN_|MAX_|SHIPPING_|FLASH_|SHIPPO_|DATA_DIR|PUBLIC_|ADMIN_|SHIP_FROM|MAIL|ORDER_|SENDGRID_|MAILGUN_|CUSTOMS_|ADDRESS_)/.test(k)) delete process.env[k];
  Object.assign(process.env, env);
  try { return loadConfig(); } finally { process.env = { ...keep }; }
}
const keyDir = tmp();
const KEY_FILE = path.join(keyDir, 'sendgrid_key');
fs.writeFileSync(KEY_FILE, 'SG.not-a-real-key\n');
const LIVE = {
  MODE: 'live', DATA_DIR: '/tmp/x', PUBLIC_BASE_URL: 'https://getflash.io', ADMIN_TOKEN: 'x'.repeat(32),
  FLASH_API_URL: 'https://api.flashapp.me/graphql', FLASH_PAYEE_USERNAME: 'payee',
  SHIPPO_API_KEY: 'shippo_live_x', SHIPPO_WEBHOOK_TOKEN: 't',
  CARD_PRICE_USD: '10', CARD_PRICE_IS_PLACEHOLDER: '0',
  SHIP_FROM_STREET1: '1 Test Way', SHIP_FROM_CITY: 'Sacramento', SHIP_FROM_STATE: 'CA', SHIP_FROM_ZIP: '95814', SHIP_FROM_PHONE: '+1 916 000 0000', SHIP_FROM_IS_PLACEHOLDER: '0',
  MAIL_TRANSPORT: 'sendgrid', SENDGRID_API_KEY_FILE: KEY_FILE, MAIL_FROM: 'noreply@getflash.io',
  ADDRESS_VALIDATION: 'on',
};

test('live: SendGrid with a key file and the PROD payee by username, no Flash API key', () => {
  const c = runConfig(LIVE);
  assert.equal(c.mode, 'live');
  assert.equal(c.flash.apiKey, '');
  assert.equal(c.flash.payeeUsername, 'payee');
  assert.equal(c.mail.transport, 'sendgrid');
  assert.equal(c.mail.replyTo, 'card@getflash.io');
  assert.equal(c.cardPriceCents, 1000);
  assert.equal(c.addressValidation, true);
  assert.equal(c.addressCheckPerIpHour, 10);
  assert.equal(c.addressCheckDailyCap, 100);
});

test('live: refuses SendGrid without a key file, in either mode', () => {
  const { SENDGRID_API_KEY_FILE, ...noKey } = LIVE;
  assert.throws(() => runConfig(noKey), /SENDGRID_API_KEY_FILE/);
  assert.throws(() => runConfig({ ...LIVE, SENDGRID_API_KEY_FILE: path.join(keyDir, 'missing') }), /SENDGRID_API_KEY_FILE/);
  assert.throws(() => runConfig({ MODE: 'test', MAIL_TRANSPORT: 'sendgrid' }), /SENDGRID_API_KEY_FILE/);
  assert.throws(() => runConfig({ ...LIVE, MAIL_TRANSPORT: 'outbox' }), /MAIL_TRANSPORT=sendgrid/);
  assert.throws(() => runConfig({ ...LIVE, MAIL_TRANSPORT: 'smtp' }), /MAIL_TRANSPORT must be/);
  assert.equal(runConfig({ ...LIVE, MAIL_TRANSPORT: 'mailgun', MAILGUN_DOMAIN: 'mg.example', MAILGUN_API_KEY: 'k' }).mail.transport, 'mailgun');
});

test('live: refuses the Flash TEST API and anything that is not Flash PROD', () => {
  assert.throws(() => runConfig({ ...LIVE, FLASH_API_URL: 'https://api.test.flashapp.me/graphql' }), /FLASH_API_URL/);
  assert.throws(() => runConfig({ ...LIVE, FLASH_API_URL: 'http://127.0.0.1:9999/graphql' }), /FLASH_API_URL/);
  assert.throws(() => runConfig({ ...LIVE, FLASH_API_URL: 'https://flashapp.me.example.com/graphql' }), /FLASH_API_URL/);
  const { FLASH_PAYEE_USERNAME, ...noPayee } = LIVE;
  assert.throws(() => runConfig(noPayee), /FLASH_PAYEE_USERNAME/);
});

test('live: refuses a placeholder price, and a CARD_PRICE_USD that disagrees with the catalog', () => {
  assert.throws(() => runConfig({ ...LIVE, CARD_PRICE_IS_PLACEHOLDER: '1' }), /CARD_PRICE_IS_PLACEHOLDER=0/);
  // The price comes from designs.json now, so CARD_PRICE_USD may be left out.
  const { CARD_PRICE_USD, ...noPrice } = LIVE;
  assert.equal(runConfig(noPrice).cardPriceCents, 1000);
  assert.throws(() => runConfig({ ...LIVE, CARD_PRICE_USD: '0' }), /CARD_PRICE_USD \(0\) is not the default design's price/);
  assert.throws(() => runConfig({ ...LIVE, CARD_PRICE_USD: '9' }), /remove CARD_PRICE_USD or make the two agree/);
});

test("live: refuses Shippo's example ship-from address and unset ship-from fields", () => {
  assert.throws(() => runConfig({ ...LIVE, SHIP_FROM_STREET1: '215 Clayton St', SHIP_FROM_CITY: 'San Francisco', SHIP_FROM_ZIP: '94117' }), /Shippo's San Francisco example/);
  assert.throws(() => runConfig({ ...LIVE, SHIP_FROM_PHONE: '+1 415 555 0100' }), /555-01xx/);
  const { SHIP_FROM_STREET1, ...noStreet } = LIVE;
  assert.throws(() => runConfig(noStreet), /SHIP_FROM_STREET1/);
});

test('live: simulate-paid and test tracking are refused', async () => {
  const dir = tmp();
  try {
    const orders = createOrders({ cfg: { mode: 'live', dataDir: dir, mail: {} }, store: createStore(dir), shippo: {}, flash: {}, mailer: {} });
    await assert.rejects(orders.simulatePaid('abcdefghjkmnpqrs'), (e) => e.status === 403);
    await assert.rejects(orders.testTrack('abcdefghjkmnpqrs', { number: 'SHIPPO_DELIVERED' }), (e) => e.status === 403);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('live: refuses a Shippo, SendGrid or Mailgun URL that is not the real service (a mock or test leftover)', () => {
  assert.throws(() => runConfig({ ...LIVE, SHIPPO_API_URL: 'http://127.0.0.1:8797' }), /SHIPPO_API_URL/);
  assert.throws(() => runConfig({ ...LIVE, SHIPPO_API_URL: 'https://api.goshippo.com.example.net' }), /SHIPPO_API_URL/);
  assert.throws(() => runConfig({ ...LIVE, SENDGRID_API_URL: 'https://127.0.0.1:9' }), /SENDGRID_API_URL/);
  assert.throws(() => runConfig({ ...LIVE, SENDGRID_API_URL: 'https://api.sendgrid.com:8443' }), /SENDGRID_API_URL/);
  assert.equal(runConfig({ ...LIVE, SHIPPO_API_URL: 'https://api.goshippo.com/', SENDGRID_API_URL: 'https://api.eu.sendgrid.com' }).mode, 'live');
  const mg = { ...LIVE, MAIL_TRANSPORT: 'mailgun', MAILGUN_DOMAIN: 'mg.example', MAILGUN_API_KEY: 'k' };
  assert.throws(() => runConfig({ ...mg, MAILGUN_API_URL: 'http://127.0.0.1:9' }), /MAILGUN_API_URL/);
  assert.equal(runConfig({ ...mg, MAILGUN_API_URL: 'https://api.eu.mailgun.net' }).mail.transport, 'mailgun');
  // Test mode keeps its mocks.
  assert.equal(runConfig({ MODE: 'test', SHIPPO_API_URL: 'http://127.0.0.1:8797' }).shippo.apiUrl, 'http://127.0.0.1:8797');
});

test('live: refuses a wallet id and a payee username together (the id would win)', () => {
  assert.throws(() => runConfig({ ...LIVE, FLASH_WALLET_ID: 'w-left-over' }), /not both/);
  const { FLASH_PAYEE_USERNAME, ...byId } = LIVE;
  assert.equal(runConfig({ ...byId, FLASH_WALLET_ID: 'w' }).flash.walletId, 'w');
});

test('mail addresses: To may carry a name, and a bad To or Reply-To fails at start', () => {
  assert.deepEqual(sendgridBody('noreply@getflash.io', { to: 'Flash <card@getflash.io>', subject: 'S', text: 'T' }).personalizations, [{ to: [{ email: 'card@getflash.io', name: 'Flash' }] }]);
  assert.throws(() => runConfig({ ...LIVE, ORDER_EMAIL_TO: 'card at getflash' }), /ORDER_EMAIL_TO/);
  assert.throws(() => runConfig({ ...LIVE, ORDER_EMAIL_REPLY_TO: 'card@getflash' }), /ORDER_EMAIL_REPLY_TO/);
});

test.after(() => fs.rmSync(keyDir, { recursive: true, force: true }));
