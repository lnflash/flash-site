// End-to-end check of the Flashcard checkout in headless system Chrome.
// Starts the Shippo mock, the Flash mock (unless FLASH_API_URL points elsewhere), the service and a static
// server on free local ports, drives /cards/ and /cards/order/, then stops everything.
//
//   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core SHOTS=/path/to/shots node scripts/e2e.mjs
//
// Nothing here pays a real invoice: payment is simulated (mock /__mock/pay, or the test-mode admin route).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SVC = path.resolve(HERE, '..');
const SHOTS = process.env.SHOTS || '';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BASE_PORT = Number(process.env.E2E_PORT || 28700);
const P = { shippo: BASE_PORT + 1, flash: BASE_PORT + 2, api: BASE_PORT + 3, web: BASE_PORT + 4 };
const ADMIN = 'e2e-admin-' + Math.random().toString(36).slice(2);
const HMAC = 'e2e-hmac-' + Math.random().toString(36).slice(2);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-order-e2e-'));
const REAL_FLASH = process.env.FLASH_API_URL || '';
const WEB = `http://127.0.0.1:${P.web}`;
const API = `${WEB}/api/cards`;

const procs = [];
function start(args, env) {
  const p = spawn(process.execPath, args, { cwd: SVC, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = '';
  p.stdout.on('data', (d) => (p.log += d));
  p.stderr.on('data', (d) => (p.log += d));
  procs.push(p);
  return p;
}
function stopAll() {
  for (const p of procs) { try { p.kill(); } catch {} }
  fs.rmSync(DATA, { recursive: true, force: true });
}
process.on('exit', stopAll);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, step = 150) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch {}
    await wait(step);
  }
  return null;
}
async function j(method, url, body, headers = {}) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  let b = null;
  try { b = await r.json(); } catch {}
  return { status: r.status, body: b };
}
const admin = (method, p, body) => j(method, `${API}/admin${p}`, body, { authorization: `Bearer ${ADMIN}` });

async function main() {
  start(['mock/shippo-mock.js'], { MOCK_SHIPPO_PORT: P.shippo, MOCK_SHIPPO_WEBHOOK_URL: `http://127.0.0.1:${P.api}/api/cards/shippo/webhook`, MOCK_SHIPPO_HMAC_SECRET: HMAC });
  if (!REAL_FLASH) start(['mock/flash-mock.js'], { MOCK_FLASH_PORT: P.flash });
  const svc = start(['src/server.js'], {
    MODE: 'test', PORT: P.api, DATA_DIR: DATA, ADMIN_TOKEN: ADMIN, PUBLIC_BASE_URL: WEB,
    SHIPPO_API_URL: `http://127.0.0.1:${P.shippo}`, SHIPPO_API_KEY: 'shippo_test_e2emock', SHIPPO_WEBHOOK_HMAC_SECRET: HMAC,
    FLASH_API_URL: REAL_FLASH || `http://127.0.0.1:${P.flash}/graphql`,
    FLASH_API_KEY: REAL_FLASH ? (process.env.FLASH_API_KEY || '') : 'e2e-mock-key',
    FLASH_WALLET_ID: REAL_FLASH ? process.env.FLASH_WALLET_ID : 'mock-usd-wallet',
  });
  start(['scripts/dev-static.js'], { STATIC_PORT: P.web, API_PORT: P.api });
  if (!(await until(async () => (await fetch(`${API}/health`)).ok, 10000))) throw new Error('stack did not start:\n' + procs.map((p) => p.log).join('\n'));
  console.log(`stack up: web ${WEB}, flash ${REAL_FLASH ? 'REAL ' + REAL_FLASH : 'mock'}, shippo mock`);

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const errors = [];
  let expect404 = false;
  async function newPage(width) {
    const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 }, deviceScaleFactor: width < 600 ? 2 : 1, isMobile: width < 600, hasTouch: width < 600 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${width}: pageerror ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !(expect404 && /404/.test(m.text()))) errors.push(`${width}: console ${m.text()}`); });
    page.on('requestfailed', (r) => { if (r.url().startsWith(WEB)) errors.push(`${width}: requestfailed ${r.url()}`); });
    return page;
  }
  async function shot(page, name, full = false) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await wait(250);
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: full });
  }
  const total = (page) => page.locator('#fc-v-total').innerText();

  // ---------------- phone, 390 ----------------
  const page = await newPage(390);
  await page.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
  check('config loads and test bar shows', await page.locator('#fc-testbar').isVisible());
  check('placeholder price is marked', Boolean(await until(async () => (await page.locator('#fc-each').textContent()).includes('Placeholder price'))));

  // Counter by mouse and keyboard
  await page.click('#fc-plus');
  check('plus adds a card', (await page.inputValue('#fc-cards')) === '11');
  await page.click('#fc-minus');
  check('minus removes a card', (await page.inputValue('#fc-cards')) === '10');
  await page.click('.fc-pick[data-n="50"]');
  check('quick pick sets 50', (await page.inputValue('#fc-cards')) === '50' && (await page.getAttribute('.fc-pick[data-n="50"]', 'aria-pressed')) === 'true');
  await page.focus('#fc-cards');
  await page.keyboard.press('ArrowUp');
  check('arrow up on the counter', (await page.inputValue('#fc-cards')) === '51');
  await page.fill('#fc-cards', '250');
  check('over the maximum shows an error', (await page.locator('#fc-cards-err').innerText()).includes('200'));
  await page.fill('#fc-cards', '25');
  check('error clears at 25', (await page.locator('#fc-cards-err').innerText()) === '');

  // Country picker by keyboard
  await page.click('#fc-country');
  check('picker opens with popular countries', (await page.locator('#fc-country-list .fc-group').first().innerText()).toLowerCase().includes('popular'));
  await page.keyboard.type('el sal');
  await page.keyboard.press('Enter');
  check('keyboard picks El Salvador', (await page.inputValue('#fc-country-code')) === 'SV' && (await page.inputValue('#fc-country')) === 'El Salvador');
  // ...and by mouse
  await page.click('#fc-country');
  await page.fill('#fc-country', 'jam');
  await page.click('#fc-opt-JM');
  check('mouse picks Jamaica', (await page.inputValue('#fc-country-code')) === 'JM');
  check('Jamaica asks for a parish and hides the postal code', (await page.locator('#fc-state-label').innerText()) === 'Parish' && !(await page.locator('#fc-zip-wrap').isVisible()));
  check('import tax line shows for Jamaica', (await page.locator('#fc-duty').innerText()).includes('Postage only. Import taxes are paid by you on delivery.'));
  await page.keyboard.press('Escape');

  // Estimate before the address, then live rates
  const est = await until(async () => { const t = await total(page); return t.startsWith('about') ? t : null; });
  check('estimate before the address', est === 'about $163', est || 'none'); // 25 x $5 + $38 table
  await page.fill('#fc-name', 'Keisha Brown');
  await page.fill('#fc-street1', '12 Hope Road');
  await page.fill('#fc-city', 'Kingston');
  await page.click('#fc-state');
  check('Jamaica: parish pick list with 14 parishes', (await page.locator('#fc-state-list [role="option"]').count()) === 14);
  await page.keyboard.type('st and');
  await page.keyboard.press('Enter');
  check('parish picked by keyboard', (await page.inputValue('#fc-state')) === 'St. Andrew');
  await page.evaluate(() => window.scrollTo(0, document.querySelector('#fc-h-ship').getBoundingClientRect().top + window.scrollY - 80));
  await shot(page, 'addr-jm-390');
  const live = await until(async () => (await page.locator('#fc-rates .fc-rate').count()) >= 1 && !(await total(page)).startsWith('about') ? await total(page) : null);
  check('live rates replace the estimate', Boolean(live), live || 'none');
  const ratesCount = await page.locator('#fc-rates .fc-rate').count();
  check('cheapest and fastest offered', ratesCount === 2, String(ratesCount));
  const before = await total(page);
  await page.click('#fc-plus');
  const after = await until(async () => { const t = await total(page); return t !== before && !(await page.locator('#fc-sum').getAttribute('class')).includes('fc-updating') ? t : null; });
  check('total updates when the count changes', Boolean(after), `${before} -> ${after}`);
  await page.locator('#fc-rates .fc-rate').nth(1).click();
  const fastTotal = await total(page);
  check('choosing the fast option changes the total', fastTotal !== after, `${after} -> ${fastTotal}`);
  await page.locator('#fc-rates .fc-rate').nth(0).click();

  // Fallback table when Shippo fails
  await j('POST', `http://127.0.0.1:${P.shippo}/__mock/fail`, { on: true });
  await page.fill('#fc-cards', '50');
  const fb = await until(async () => (await page.locator('#fc-notice').isVisible()) ? await page.locator('#fc-notice').innerText() : null);
  check('fallback table used when Shippo fails', Boolean(fb) && (await page.locator('#fc-rates .fc-r-price').first().innerText()) === '$38', fb || 'no notice');
  await page.evaluate(() => window.scrollTo(0, document.querySelector('#fc-h-del').getBoundingClientRect().top + window.scrollY - 96));
  await shot(page, 'fallback-390');
  await j('POST', `http://127.0.0.1:${P.shippo}/__mock/fail`, { on: false });
  await page.fill('#fc-cards', '25');
  await until(async () => !(await page.locator('#fc-notice').isVisible()));

  // Bad input
  await page.fill('#fc-email', 'not-an-email');
  await page.click('#fc-pay');
  const alert = await until(async () => (await page.locator('#fc-alert').isVisible()) ? await page.locator('#fc-alert').innerText() : null);
  check('bad input: summary of fixes', alert === '2 fields need a fix.', alert || 'none');
  check('bad input: field errors and focus', (await page.locator('#fc-org-err').innerText()).length > 0 && (await page.locator('#fc-email-err').innerText()).includes('name@example.com') && (await page.evaluate(() => document.activeElement.id)) === 'fc-org');
  check('bad input: aria-invalid set', (await page.getAttribute('#fc-email', 'aria-invalid')) === 'true');
  await shot(page, 'errors-390');
  // US: state pick list and a ZIP code in the right shape
  await page.click('#fc-country'); await page.fill('#fc-country', 'United States'); await page.keyboard.press('Enter');
  check('US: State list and ZIP code label', (await page.locator('#fc-state-label').innerText()) === 'State' && (await page.locator('#fc-zip-label').innerText()) === 'ZIP code');
  await page.click('#fc-state'); await page.keyboard.type('calif');
  check('US: state list filters', (await page.locator('#fc-state-list [role="option"]').count()) === 1);
  await page.click('#fc-state-list [role="option"]');
  check('US: state picked by mouse', (await page.inputValue('#fc-state')) === 'California');
  await page.fill('#fc-city', 'San Francisco');
  await page.fill('#fc-zip', '12');
  await page.click('#fc-pay');
  check('US: ZIP code checked', String(await until(async () => page.locator('#fc-zip-err').innerText())).startsWith('Check the zip code'));
  await page.fill('#fc-zip', '94117');
  await page.evaluate(() => window.scrollTo(0, document.querySelector('#fc-h-ship').getBoundingClientRect().top + window.scrollY - 80));
  await shot(page, 'addr-us-390');
  // Nigeria and Indonesia
  await page.click('#fc-country'); await page.fill('#fc-country', 'Nigeria'); await page.keyboard.press('Enter');
  await page.click('#fc-state');
  check('Nigeria: 37 states, postcode optional', (await page.locator('#fc-state-list [role="option"]').count()) === 37 && await page.locator('#fc-zip-opt').isVisible());
  await page.keyboard.press('Escape');
  await page.click('#fc-country'); await page.fill('#fc-country', 'Indonesia'); await page.keyboard.press('Enter');
  await page.fill('#fc-city', 'Jakarta');
  await page.click('#fc-state'); await page.keyboard.type('jakarta'); await page.keyboard.press('Enter');
  await page.fill('#fc-zip', '10220');
  check('Indonesia: province list', (await page.locator('#fc-state-label').innerText()) === 'Province' && (await page.inputValue('#fc-state')) === 'Jakarta');
  await page.evaluate(() => window.scrollTo(0, document.querySelector('#fc-h-ship').getBoundingClientRect().top + window.scrollY - 80));
  await shot(page, 'addr-id-390');
  await page.click('#fc-country'); await page.fill('#fc-country', 'Jamaica'); await page.keyboard.press('Tab');
  check('typing a full name and Tab picks it', (await page.inputValue('#fc-country-code')) === 'JM');
  await page.fill('#fc-city', 'Kingston');
  await page.click('#fc-state'); await page.keyboard.type('St Andrew'); await page.keyboard.press('Enter');

  await page.fill('#fc-org', 'Kingston Bitcoin Club');
  await page.fill('#fc-email', 'club@example.com');
  await until(async () => (await page.locator('#fc-rates .fc-rate').count()) === 2);
  await page.evaluate(() => window.scrollTo(0, document.querySelector('#fc-h-ship').getBoundingClientRect().top + window.scrollY - 80));
  await shot(page, 'form-390');
  await page.locator('#fc-sum').scrollIntoViewIfNeeded();
  await shot(page, 'summary-390');
  await page.evaluate(() => window.scrollTo(0, document.querySelector('#fc-h-ship').getBoundingClientRect().top + window.scrollY - 80));
  check('phone bar shows the total while the summary is off screen', await until(async () => (await page.locator('#fc-bar').getAttribute('class')).includes('fc-show')) !== null);
  await shot(page, 'bar-390');

  // Order and invoice
  const expected = await total(page);
  await page.click('#fc-pay');
  const inv = await until(async () => (await page.locator('#fc-invoice').isVisible()) ? true : null, 15000);
  check('order makes an invoice', Boolean(inv), REAL_FLASH ? 'Flash TEST' : 'Flash mock');
  check('invoice shows the same total', (await page.locator('#fc-inv-usd').innerText()) === expected, `${expected} vs ${await page.locator('#fc-inv-usd').innerText()}`);
  check('QR code drawn', (await page.locator('#fc-qr svg').count()) === 1);
  const pr = (await page.getAttribute('#fc-open-wallet', 'href')).replace(/^lightning:/, '');
  check('wallet link carries the invoice', /^ln/.test(pr));
  await shot(page, 'invoice-390');

  // Simulated payment
  const orders = (await admin('GET', '/orders')).body;
  const orderId = orders[0].id;
  if (REAL_FLASH) await admin('POST', `/orders/${orderId}/simulate-paid`);
  else await j('POST', `http://127.0.0.1:${P.flash}/__mock/pay`, { paymentRequest: pr });
  const paid = await until(async () => (await page.locator('#fc-paid').isVisible()) ? true : null, 12000);
  check('simulated payment moves the page to paid', Boolean(paid));
  await shot(page, 'paid-390');
  const outbox = fs.readdirSync(path.join(DATA, 'outbox'));
  const mail = outbox.length ? fs.readFileSync(path.join(DATA, 'outbox', outbox[0]), 'utf8') : '';
  check('order email written to the outbox for card@getflash.io', outbox.length === 1 && mail.includes('To: card@getflash.io') && mail.includes(orderId) && mail.includes('12 Hope Road'));

  // Label by API (Shippo test mode, here the mock)
  const lab = await admin('POST', `/orders/${orderId}/label`, { mode: 'api' });
  const tn = lab.body?.shipment?.trackingNumber;
  check('label bought by API', lab.status === 200 && Boolean(tn), tn || JSON.stringify(lab.body));
  const again = await admin('POST', `/orders/${orderId}/label`, { mode: 'api' });
  check('no second label for the same order', again.status === 409);

  // Status page and tracking webhooks
  const sp = await newPage(390);
  await sp.goto(`${WEB}/cards/order/?id=${orderId}`, { waitUntil: 'networkidle' });
  check('status page: label created', (await sp.locator('#fc-s-title').innerText()) === 'Label created');
  const adv = (body) => j('POST', `http://127.0.0.1:${P.shippo}/__mock/advance`, { trackingNumber: tn, ...body });
  const a1 = await adv({ status: 'TRANSIT', substatus: 'package_accepted', details: 'Accepted at USPS origin facility', city: 'San Francisco', state: 'CA', country: 'US', date: '2026-12-03T17:20:00Z' });
  check('webhook accepted with a good signature', a1.body?.status === 200 && a1.body?.body?.updated === orderId, JSON.stringify(a1.body));
  await adv({ status: 'TRANSIT', substatus: 'package_departed', details: 'Departed USPS international facility', city: 'Miami', state: 'FL', country: 'US', date: '2026-12-05T09:05:00Z' });
  await sp.reload({ waitUntil: 'networkidle' });
  check('status page: in transit after two events', (await sp.locator('#fc-s-title').innerText()) === 'In transit');
  check('status page: four steps done', (await sp.locator('.fc-step.fc-done').count()) === 4);
  await shot(sp, 'status-390', true);
  const forged = await j('POST', `${API}/shippo/webhook`, { event: 'track_updated', data: { tracking_number: tn, tracking_status: { status: 'DELIVERED' } } }, { 'shippo-auth-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` });
  check('forged webhook refused', forged.status === 401);
  const unsigned = await j('POST', `${API}/shippo/webhook`, { event: 'track_updated', data: { tracking_number: tn } });
  check('unsigned webhook refused', unsigned.status === 401);
  await adv({ status: 'TRANSIT', substatus: 'out_for_delivery', details: 'Out for delivery', city: 'Kingston', country: 'JM', date: '2026-12-15T08:00:00Z' });
  await adv({ status: 'DELIVERED', substatus: 'delivered', details: 'Delivered', city: 'Kingston', country: 'JM', date: '2026-12-15T13:40:00Z' });
  await sp.reload({ waitUntil: 'networkidle' });
  check('status page: delivered, all six steps done', (await sp.locator('#fc-s-title').innerText()) === 'Delivered' && (await sp.locator('.fc-step.fc-done').count()) === 6);
  await shot(sp, 'delivered-390', true);
  const view = (await j('GET', `${API}/orders/${orderId}`)).body;
  check('public order data has no email or street', !JSON.stringify(view).includes('club@example.com') && !JSON.stringify(view).includes('Hope Road'));

  // A second order through the API: label by hand
  const q2 = (await j('POST', `${API}/quote`, { cards: 10, address: { country: 'US', name: 'Ana Ruiz', street1: '500 Market St', city: 'Oakland', state: 'CA', zip: '94607' } })).body;
  const o2 = await j('POST', `${API}/orders`, { cards: 10, organisation: 'Bay Builders', email: 'ana@example.com', address: { country: 'US', name: 'Ana Ruiz', street1: '500 Market St', city: 'Oakland', state: 'CA', zip: '94607' }, quoteId: q2.quoteId, rateId: q2.rates[0].id });
  check('API order with a US address', o2.status === 201 && o2.body.totals.totalCents === 5000 + q2.rates[0].shippingCents);
  const reuse = await j('POST', `${API}/orders`, { cards: 10, organisation: 'Bay Builders', email: 'ana@example.com', address: { country: 'US', name: 'Ana Ruiz', street1: '500 Market St', city: 'Oakland', state: 'CA', zip: '94607' }, quoteId: q2.quoteId, rateId: q2.rates[0].id });
  check('a quote is used once', reuse.status === 409);
  const tampered = await j('POST', `${API}/quote`, { cards: 10, address: { country: 'US', name: 'Ana Ruiz', street1: '500 Market St', city: 'Oakland', state: 'CA', zip: '94607' } });
  const swap = await j('POST', `${API}/orders`, { cards: 200, organisation: 'Bay Builders', email: 'ana@example.com', address: { country: 'US', name: 'Ana Ruiz', street1: '500 Market St', city: 'Oakland', state: 'CA', zip: '94607' }, quoteId: tampered.body.quoteId, rateId: tampered.body.rates[0].id });
  check('a quote for 10 cards cannot buy 200', swap.status === 409);
  const early = await admin('POST', `/orders/${o2.body.id}/label`, { mode: 'manual', carrier: 'usps', trackingNumber: '9400111899223344556677' });
  check('no label before payment', early.status === 409);
  await admin('POST', `/orders/${o2.body.id}/simulate-paid`);
  const man = await admin('POST', `/orders/${o2.body.id}/label`, { mode: 'manual', carrier: 'usps', trackingNumber: '9400111899223344556677' });
  check('label by hand with a pasted tracking number', man.status === 200 && man.body.shipment.mode === 'manual');
  const v2 = (await j('GET', `${API}/orders/${o2.body.id}`)).body;
  check('hand label shows on the order page', v2.shipment?.trackingNumber === '9400111899223344556677' && v2.steps[1].done);
  check('admin routes need the token', (await j('GET', `${API}/admin/orders`)).status === 401);
  check('bad JSON is a 400', (await fetch(`${API}/quote`, { method: 'POST', body: '{' })).status === 400);
  check('unknown country refused', (await j('POST', `${API}/quote`, { cards: 10, address: { country: 'KP' } })).status === 400);

  // Status page for a wrong id
  expect404 = true;
  await sp.goto(`${WEB}/cards/order/?id=aaaaaaaaaaaaaaaa`, { waitUntil: 'load' });
  check('unknown order says so', Boolean(await until(async () => (await sp.locator('#fc-s-title').innerText()) === 'We could not find this order')));

  expect404 = false;

  // Address check: the mock corrects "San Fransisco" and does not know "Nowhere"
  const sg = await newPage(390);
  await sg.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
  await sg.click('#fc-country'); await sg.keyboard.type('United States'); await sg.keyboard.press('Enter');
  await sg.fill('#fc-name', 'Ana Ruiz'); await sg.fill('#fc-street1', '215 Clayton'); await sg.fill('#fc-city', 'San Fransisco');
  await sg.click('#fc-state'); await sg.keyboard.type('CA'); await sg.keyboard.press('Enter');
  await sg.fill('#fc-zip', '94117'); await sg.fill('#fc-org', 'Bay Builders'); await sg.fill('#fc-email', 'ana@example.com');
  await until(async () => (await sg.locator('#fc-rates .fc-rate').count()) >= 1);
  await sg.click('#fc-pay');
  const sgShown = await until(async () => (await sg.locator('#fc-suggest').isVisible()) ? await sg.locator('#fc-sg-theirs').innerText() : null);
  check('address check suggests a correction', Boolean(sgShown) && sgShown.includes('San Francisco') && sgShown.includes('215 Clayton St'), sgShown || 'none');
  await shot(sg, 'addr-suggest-390');
  await sg.click('#fc-sg-use');
  check('using the suggestion fills the form and goes to the invoice', Boolean(await until(async () => sg.locator('#fc-invoice').isVisible(), 15000)) && (await sg.inputValue('#fc-city')) === 'San Francisco');
  await sg.click('#fc-back');
  await sg.fill('#fc-street1', '99999 Nowhere Blvd');
  await sg.click('#fc-pay');
  const bad = await until(async () => (await sg.locator('#fc-suggest').isVisible()) ? await sg.locator('#fc-sg-title').innerText() : null);
  check('address check: not found shows the reason', bad === 'We could not confirm this address' && (await sg.locator('#fc-sg-text').innerText()).includes('not present'));
  await shot(sg, 'addr-invalid-390');
  await sg.click('#fc-sg-keep');
  check('"Use it anyway" goes on to the invoice', Boolean(await until(async () => sg.locator('#fc-invoice').isVisible(), 15000)));
  await sg.close();

  // ---------------- desktop, 1440 ----------------
  if (SHOTS) {
    const d = await newPage(1440);
    await d.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await d.click('.fc-pick[data-n="25"]');
    await d.click('#fc-country'); await d.keyboard.type('Jamaica'); await d.keyboard.press('Enter');
    await d.fill('#fc-name', 'Keisha Brown'); await d.fill('#fc-street1', '12 Hope Road'); await d.fill('#fc-city', 'Kingston'); await d.click('#fc-state'); await d.keyboard.type('St Andrew'); await d.keyboard.press('Enter');
    await d.fill('#fc-org', 'Kingston Bitcoin Club'); await d.fill('#fc-email', 'club@example.com');
    await until(async () => (await d.locator('#fc-rates .fc-rate').count()) === 2);
    await d.evaluate(() => window.scrollTo(0, 380));
    await shot(d, 'form-1440');
    await d.click('#fc-country'); await d.fill('#fc-country', 'n');
    await shot(d, 'picker-1440');
    await d.keyboard.press('Escape');
    await d.click('#fc-pay');
    await until(async () => d.locator('#fc-invoice').isVisible(), 15000);
    await shot(d, 'invoice-1440');
    const pr2 = (await d.getAttribute('#fc-open-wallet', 'href')).replace(/^lightning:/, '');
    const id2 = (await admin('GET', '/orders')).body.find((o) => o.status === 'awaiting_payment').id;
    if (REAL_FLASH) await admin('POST', `/orders/${id2}/simulate-paid`); else await j('POST', `http://127.0.0.1:${P.flash}/__mock/pay`, { paymentRequest: pr2 });
    await until(async () => d.locator('#fc-paid').isVisible(), 12000);
    await shot(d, 'paid-1440');
    await d.goto(`${WEB}/cards/order/?id=${orderId}`, { waitUntil: 'networkidle' });
    await shot(d, 'status-delivered-1440');
    const l2 = (await admin('POST', `/orders/${id2}/label`, { mode: 'api' })).body.shipment.trackingNumber;
    await j('POST', `http://127.0.0.1:${P.shippo}/__mock/advance`, { trackingNumber: l2, status: 'TRANSIT', substatus: 'package_accepted', city: 'San Francisco', state: 'CA', country: 'US', date: '2026-12-03T17:20:00Z' });
    await d.goto(`${WEB}/cards/order/?id=${id2}`, { waitUntil: 'networkidle' });
    await shot(d, 'status-1440');
  }

  const own = errors.filter((e) => !/btc|coingecko|price|ERR_NAME_NOT_RESOLVED/i.test(e));
  check('no page errors', own.length === 0, own.slice(0, 5).join(' | '));
  if (errors.length !== own.length) console.log('ignored third-party errors:', errors.filter((e) => !own.includes(e)).slice(0, 5));
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) console.log('service log tail:\n' + svc.log.split('\n').slice(-15).join('\n'));
  stopAll();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); console.log(procs.map((p) => p.log).join('\n').slice(-3000)); stopAll(); process.exit(2); });
