import { randomBytes } from 'node:crypto';
// End-to-end check of the eCash Card checkout in headless system Chrome.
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
const ADMIN = 'e2e-admin-' + randomBytes(12).toString('hex');
const HMAC = 'e2e-hmac-' + randomBytes(12).toString('hex');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-order-e2e-'));
const REAL_FLASH = process.env.FLASH_API_URL || '';
const WEB = `http://127.0.0.1:${P.web}`;
const API = `${WEB}/api/cards`;

// Two designs for the run: the shipped catalog plus a second one, so the picker shows and a design's own
// price is used. The default stays the shipped one.
const DESIGNS_FILE = path.join(DATA, 'designs.json');
{
  const shipped = JSON.parse(fs.readFileSync(path.join(SVC, 'designs.json'), 'utf8'));
  const base = shipped.designs.find((d) => d.id === shipped.defaultDesign);
  fs.writeFileSync(DESIGNS_FILE, JSON.stringify({ ...shipped, designs: [...shipped.designs, { ...base, id: 'e2e-midnight', name: 'Midnight', priceCents: base.priceCents + 500 }] }));
}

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
// Every .eml in the outbox, oldest first, with its To, Subject and HTML part.
function readOutbox() {
  const dir = path.join(DATA, 'outbox');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort().map((f) => {
    const raw = fs.readFileSync(path.join(dir, f), 'utf8');
    const hdr = (n) => (raw.match(new RegExp(`^${n}: (.*)$`, 'm')) || [])[1] || '';
    const b = (raw.match(/boundary="([^"]+)"/) || [])[1];
    const html = b ? (raw.split(`--${b}`).find((x) => x.includes('Content-Type: text/html')) || '').split('\r\n\r\n').slice(1).join('\r\n\r\n') : '';
    return { file: f, raw, to: hdr('To'), subject: hdr('Subject'), html };
  });
}
const admin = (method, p, body) => j(method, `${API}/admin${p}`, body, { authorization: `Bearer ${ADMIN}` });

async function main() {
  start(['mock/shippo-mock.js'], { MOCK_SHIPPO_PORT: P.shippo, MOCK_SHIPPO_WEBHOOK_URL: `http://127.0.0.1:${P.api}/api/cards/shippo/webhook`, MOCK_SHIPPO_HMAC_SECRET: HMAC });
  if (!REAL_FLASH) start(['mock/flash-mock.js'], { MOCK_FLASH_PORT: P.flash });
  const svc = start(['src/server.js'], {
    MODE: 'test', PORT: P.api, DATA_DIR: DATA, ADMIN_TOKEN: ADMIN, PUBLIC_BASE_URL: WEB,
    SHIPPO_API_URL: `http://127.0.0.1:${P.shippo}`, SHIPPO_API_KEY: 'shippo_test_e2emock', SHIPPO_WEBHOOK_HMAC_SECRET: HMAC,
    FLASH_API_URL: REAL_FLASH || `http://127.0.0.1:${P.flash}/graphql`,
    // Each review page below stands for its own buyer: the per-IP limits apply to each, as in production.
    TRUST_PROXY: '1',
    FLASH_API_KEY: REAL_FLASH ? (process.env.FLASH_API_KEY || '') : 'e2e-mock-key',
    FLASH_WALLET_ID: REAL_FLASH ? process.env.FLASH_WALLET_ID : 'mock-usd-wallet',
    ADDRESS_SUGGEST_URL: 'mock', DESIGNS_FILE,
  });
  start(['scripts/dev-static.js'], { STATIC_PORT: P.web, API_PORT: P.api });
  if (!(await until(async () => (await fetch(`${API}/health`)).ok, 10000))) throw new Error('stack did not start:\n' + procs.map((p) => p.log).join('\n'));
  console.log(`stack up: web ${WEB}, flash ${REAL_FLASH ? 'REAL ' + REAL_FLASH : 'mock'}, shippo mock`);

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const errors = [];
  let expect404 = false;
  let expectStatus = null; // a status the checks below provoke on purpose, e.g. /40[09]/
  async function newPage(width, ip) {
    const ctx = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 }, deviceScaleFactor: width < 600 ? 2 : 1, isMobile: width < 600, hasTouch: width < 600 });
    const page = await ctx.newPage();
    if (ip) await page.route(`${WEB}/api/cards/**`, (r) => r.continue({ headers: { ...r.request().headers(), 'x-forwarded-for': ip } }));
    page.on('pageerror', (e) => errors.push(`${width}: pageerror ${e.message} ${String(e.stack || '').split('\n').slice(1, 3).join(' ')}`));
    page.on('console', (m) => { if (m.type() === 'error' && !(expect404 && /40[14]/.test(m.text())) && !(expectStatus && expectStatus.test(m.text()))) errors.push(`${width}: console ${m.text()} @${(m.location() || {}).url || ''}`); });
    // An image whose load a navigation cut short (ERR_ABORTED) is not a broken page.
    page.on('requestfailed', (r) => { if (r.url().startsWith(WEB) && !(r.resourceType() === 'image' && /ERR_ABORTED/.test((r.failure() || {}).errorText || ''))) errors.push(`${width}: requestfailed ${r.url()} ${(r.failure() || {}).errorText || ''}`); });
    // The address fields live in the address sheet. A field there is reached as a buyer reaches it: the sheet
    // opens on it first (town and postcode by hand). A control outside the sheet closes it first.
    for (const m of ['fill', 'click', 'focus', 'check']) {
      const orig = page[m].bind(page);
      page[m] = async (sel, ...a) => {
        const moved = await page.evaluate((s) => {
          const el = document.querySelector(s), S = window.fcSheet, dlg = document.getElementById('fc-addr');
          if (!el || !S || !dlg) return false;
          if (dlg.contains(el)) { if (!S.isOpen() || el.closest('[hidden]')) { S.reveal(el); return true; } return false; }
          if (S.isOpen()) { S.close(); return true; }
          return false;
        }, sel).catch(() => false);
        if (moved) await wait(350);
        return orig(sel, ...a);
      };
    }
    return page;
  }
  async function shot(page, name, full = false) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    if (full) await page.evaluate(() => window.scrollTo(0, 0)); // a sticky bar would land mid-page otherwise
    await wait(250);
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: full });
  }
  const total = (page) => page.locator('#fc-v-total').innerText();
  const sheetOpen = (p) => p.evaluate(() => Boolean(window.fcSheet && window.fcSheet.isOpen()));
  async function tap(p, sel) { await p.focus(sel); await p.locator(sel).click(); }
  // Pay sits in the dock, always in view (the wrapper closes the address sheet first).
  async function pay(p) { await p.click('#fc-pay'); }
  // One screen: no sideways scroll, every visible control at least 12 px inside the screen edges, and the
  // dock's Pay fully in view.
  const fits = (p) => p.evaluate(() => {
    const w = innerWidth, h = innerHeight, de = document.documentElement;
    const bad = [...document.querySelectorAll('#fc-order input:not([type=hidden]), #fc-order button, #fc-badge, #fc-sum, #fc-order a.fc-btn')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (!r.width || el.closest('[hidden]') || el.closest('.fc-hp') || getComputedStyle(el).visibility === 'hidden') return false;
      if (el.closest('.fc-dtiles')) return false; // the design tiles scroll sideways by design
      return r.left < 12 || r.right > w - 12;
    }).map((el) => el.id || el.className);
    const pay = document.getElementById('fc-pay').getBoundingClientRect();
    const payIn = document.getElementById('fc-invoice').hidden ? pay.bottom <= h && pay.top >= 0 : true;
    return de.scrollWidth <= w && payIn && !bad.length ? true : JSON.stringify({ sw: de.scrollWidth, pay: [pay.top, pay.bottom, h], bad });
  });

  // ---------------- phone, 390 ----------------
  const conf0 = (await j('GET', `${API}/config`)).body;
  const unit = (conf0.designs.find((d) => d.id === conf0.defaultDesign) || {}).priceCents;
  const usd = (c) => '$' + (c % 100 ? (c / 100).toFixed(2) : String(c / 100));
  const orderPosts = [];
  const page = await newPage(390);
  page.on('request', (r) => { if (r.method() === 'POST' && /\/api\/cards\/orders$/.test(r.url())) orderPosts.push(r.url()); });
  await page.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
  check('config loads and test bar shows', await page.locator('#fc-testbar').isVisible());
  check('placeholder price is marked', Boolean(await until(async () => (await page.locator('#fc-each').textContent()).includes('Placeholder price'))));
  check('one sheet: no steps, no Next, the page opens on one card', (await page.locator('#fc-next').count()) === 0 && (await page.locator('.fc-pane').count()) === 0 && (await page.inputValue('#fc-cards')) === '1');

  // Counter by mouse and keyboard
  await page.click('#fc-plus');
  check('plus adds a card', (await page.inputValue('#fc-cards')) === '2');
  await page.click('#fc-minus');
  check('minus removes a card', (await page.inputValue('#fc-cards')) === '1');
  check('minus is off at one card', (await page.inputValue('#fc-cards')) === '1' && (await page.locator('#fc-minus').isDisabled()));
  await page.focus('#fc-cards');
  await page.keyboard.press('ArrowUp');
  check('arrow up on the counter', (await page.inputValue('#fc-cards')) === '2');
  await page.fill('#fc-cards', '250');
  check('over the maximum shows an error', (await page.locator('#fc-cards-err').innerText()).includes('200'));
  await page.fill('#fc-cards', '25');
  check('error clears at 25', (await page.locator('#fc-cards-err').innerText()) === '');

  // The dock: the card subtotal and "Add address" until the price is complete
  const sub = await until(async () => ((await total(page)) === usd(25 * unit) ? await total(page) : null));
  check('before the address the dock shows the cards, priced from the catalog', (await page.locator('#fc-dock-lbl').innerText()) === 'Cards' && sub === usd(25 * unit), `${await page.locator('#fc-dock-lbl').innerText()} ${await total(page)}`);
  check('the button says "Add address"', (await page.locator('#fc-pay-t').innerText()) === 'Add address');
  check('no line items before the price is complete', await page.locator('#fc-lines').isHidden());
  const fit0 = await fits(page);
  check('the sheet fits the screen, Pay in view', fit0 === true, String(fit0));
  await shot(page, 'sheet-390');

  // Only Pay places an order: Enter in a field submits nothing
  await page.focus('#fc-cards');
  await page.keyboard.press('Enter');
  await page.focus('#fc-email');
  await page.keyboard.press('Enter');
  await wait(500);
  check('Enter in a field places no order and opens nothing', orderPosts.length === 0 && !(await sheetOpen(page)) && (await page.locator('#fc-invoice').isHidden()) && (await page.locator('#fc-alert-wrap').isHidden()));

  // Pay with no address opens the address sheet, with no error message
  await page.click('#fc-pay');
  check('Pay with no address opens the address sheet', Boolean(await until(() => sheetOpen(page), 3000)) && (await page.locator('#fc-alert-wrap').isHidden()) && orderPosts.length === 0);
  const inSheet = await until(() => page.evaluate(() => document.getElementById('fc-addr').contains(document.activeElement)), 2000);
  check('the sheet is a dialog and takes focus', (await page.getAttribute('#fc-addr', 'role')) === 'dialog' && Boolean(inSheet), await page.evaluate(() => document.activeElement.id));
  check('behind the sheet is inert', await page.evaluate(() => document.getElementById('fc-scroll').inert && document.getElementById('fc-sum').inert));
  const tabbed = [];
  for (let i = 0; i < 12; i++) { await page.keyboard.press('Tab'); tabbed.push(await page.evaluate(() => document.getElementById('fc-addr').contains(document.activeElement) || (document.activeElement.id || document.activeElement.tagName))); }
  check('Tab stays inside the sheet', tabbed.every((x) => x === true), JSON.stringify(tabbed));
  check('town and postcode wait until there is a street', await page.locator('#fc-loc').isHidden());
  const fitA = await fits(page);
  check('the open sheet fits the screen', fitA === true, String(fitA));
  await shot(page, 'addr-sheet-390');
  // The first Escape may only close an open pick list.
  check('Escape closes the sheet', Boolean(await until(async () => { if (!(await sheetOpen(page))) return true; await page.keyboard.press('Escape'); return false; }, 3000, 300)));

  // Country picker by keyboard
  await page.fill('#fc-country', '');
  check('picker opens with popular countries', (await page.locator('#fc-country-list .fc-group').first().innerText()).toLowerCase().includes('popular'));
  await page.keyboard.type('el sal');
  await page.keyboard.press('Enter');
  check('keyboard picks El Salvador', (await page.inputValue('#fc-country-code')) === 'SV' && (await page.inputValue('#fc-country')) === 'El Salvador');
  // ...and by mouse
  await page.click('#fc-country');
  await page.fill('#fc-country', 'jam');
  await page.click('#fc-opt-JM');
  check('mouse picks Jamaica', (await page.inputValue('#fc-country-code')) === 'JM');
  check('Jamaica asks for a parish and hides the postal code', (await page.locator('#fc-state-label').innerText()) === 'Parish' && (await page.locator('#fc-zip-wrap').isHidden()));
  check('import tax line shows for Jamaica', (await page.locator('#fc-duty').innerText()).includes('Shipping only. Import duties and taxes may be due on delivery.'));
  check('until the address, delivery waits for it', /after your address/i.test(await page.locator('#fc-rates-wait').innerText()), await page.locator('#fc-rates-wait').innerText());

  await page.fill('#fc-name', 'Keisha Brown');
  await page.fill('#fc-street1', '12 Hope Road');
  await page.fill('#fc-city', 'Kingston');
  await page.click('#fc-state');
  check('Jamaica: parish pick list with 14 parishes', (await page.locator('#fc-state-list [role="option"]').count()) === 14);
  await page.keyboard.type('st and');
  await page.keyboard.press('Enter');
  check('parish picked by keyboard', (await page.inputValue('#fc-state')) === 'St. Andrew');
  await shot(page, 'addr-jm-390');
  await page.click('#fc-addr-done');
  check('"Use this address" closes the sheet', Boolean(await until(async () => !(await sheetOpen(page)), 5000)));
  check('the ship-to row shows the address', /Hope Road/.test(await page.locator('#fc-ship-val').innerText()) && /Kingston/.test(await page.locator('#fc-ship-val').innerText()), await page.locator('#fc-ship-val').innerText());
  const live = await until(async () => (await page.locator('#fc-rates .fc-rate').count()) >= 1 && (await page.locator('#fc-dock-lbl').innerText()) === 'Total' ? await total(page) : null);
  check('live rates and the full total', Boolean(live), live || 'none');
  const ratesCount = await page.locator('#fc-rates .fc-rate').count();
  check('cheapest and fastest offered', ratesCount === 2, String(ratesCount));
  check('the button says "Pay" and the total', (await page.locator('#fc-pay-t').innerText()) === `Pay ${live}`, await page.locator('#fc-pay-t').innerText());
  check('the line items show once the price is complete', await page.locator('#fc-lines').isVisible());
  const before = await total(page);
  await page.click('#fc-plus');
  const after = await until(async () => { const t = await total(page); return t !== before && !(await page.locator('#fc-sum').getAttribute('class')).includes('fc-updating') ? t : null; });
  check('total updates when the count changes', Boolean(after), `${before} -> ${after}`);
  await page.click('#fc-rates label.fc-rate:nth-of-type(2)');
  const fastTotal = await total(page);
  check('choosing the fast option changes the total', fastTotal !== after, `${after} -> ${fastTotal}`);
  await page.click('#fc-rates label.fc-rate:nth-of-type(1)');

  // Fallback table when Shippo fails
  await j('POST', `http://127.0.0.1:${P.shippo}/__mock/fail`, { on: true });
  await page.fill('#fc-cards', '50');
  const fb = await until(async () => (await page.locator('#fc-notice').isVisible()) ? await page.locator('#fc-notice').innerText() : null);
  check('fallback table used when Shippo fails', Boolean(fb) && (await page.locator('#fc-rates .fc-r-price').first().innerText()) === '$38', fb || 'no notice');
  await shot(page, 'fallback-390');
  await j('POST', `http://127.0.0.1:${P.shippo}/__mock/fail`, { on: false });
  await page.fill('#fc-cards', '25');
  await until(async () => !(await page.locator('#fc-notice').isVisible()));

  // Bad input
  await page.fill('#fc-email', 'not-an-email');
  await pay(page);
  const alert = await until(async () => (await page.locator('#fc-alert').isVisible()) ? await page.locator('#fc-alert').innerText() : null);
  check('bad input: summary of fixes', alert === 'One field needs a fix.', alert || 'none');
  check('bad input: field errors and focus; an empty organisation name is fine', (await page.locator('#fc-org-err').innerText()) === '' && (await page.locator('#fc-email-err').innerText()).includes('name@example.com') && (await page.evaluate(() => document.activeElement.id)) === 'fc-email');
  check('organisation name is marked optional', (await page.locator('label[for="fc-org"]').innerText()) === 'Community or organisation (optional)');
  check('bad input: aria-invalid set', (await page.getAttribute('#fc-email', 'aria-invalid')) === 'true');
  check('bad input places no order', orderPosts.length === 0);
  await shot(page, 'errors-390');
  // US: state pick list and a ZIP code in the right shape
  await page.click('#fc-country'); await page.fill('#fc-country', 'United States'); await page.keyboard.press('Enter');
  await page.evaluate(() => window.fcSheet.reveal(document.getElementById('fc-city')));
  check('US: State list and ZIP code label', (await page.locator('#fc-state-label').innerText()) === 'State' && (await page.locator('#fc-zip-label').innerText()) === 'ZIP code');
  await page.click('#fc-state'); await page.keyboard.type('calif');
  check('US: state list filters', (await page.locator('#fc-state-list [role="option"]').count()) === 1);
  await page.click('#fc-state-list [role="option"]');
  check('US: state picked by mouse', (await page.inputValue('#fc-state')) === 'California');
  await page.fill('#fc-city', 'San Francisco');
  await page.fill('#fc-zip', '12');
  await page.fill('#fc-email', 'club@example.com');
  await pay(page);
  check('US: ZIP code checked, and the sheet opens on it', String(await until(async () => page.locator('#fc-zip-err').innerText())).startsWith('Check the zip code') && (await sheetOpen(page)));
  await page.fill('#fc-zip', '94117');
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
  await shot(page, 'addr-id-390');
  await page.click('#fc-country'); await page.fill('#fc-country', 'Jamaica'); await page.keyboard.press('Tab');
  check('typing a full name and Tab picks it', (await page.inputValue('#fc-country-code')) === 'JM');
  await page.fill('#fc-city', 'Kingston');
  await page.click('#fc-state'); await page.keyboard.type('St Andrew'); await page.keyboard.press('Enter');

  await page.fill('#fc-org', 'Kingston Bitcoin Club');
  await page.click('#fc-addr-done');
  await until(async () => !(await sheetOpen(page)), 5000);
  await page.fill('#fc-email', 'club@example.com');
  await until(async () => (await page.locator('#fc-rates .fc-rate').count()) === 2);
  const estW = await page.locator("#fc-rates .fc-r-days").allInnerTexts();
  check('each estimate is the carrier day count, without "business"', estW.length === 2 && estW.every((t) => /^\d+( to \d+)? (days?|weeks)$/.test(t) && !/business/i.test(t)), JSON.stringify(estW));
  const rnames = await page.locator('#fc-rates .fc-r-name').allInnerTexts();
  check('no shipping choice says a word twice in a row', rnames.every((t) => !/\b(\w+) \1\b/.test(t)), JSON.stringify(rnames));
  check('ready to pay: Pay shows the total in the dock', (await page.locator('#fc-pay-t').innerText()) === `Pay ${await total(page)}`);
  const fit5 = await fits(page);
  check('ready to pay: fits the screen, nothing off the edge', fit5 === true, String(fit5));
  check('nothing placed an order before Pay', orderPosts.length === 0);
  await shot(page, 'form-390');
  // Order and invoice
  const expected = await total(page);
  await pay(page);
  const inv = await until(async () => (await page.locator('#fc-invoice').isVisible()) ? true : null, 15000);
  check('order makes an invoice', Boolean(inv), REAL_FLASH ? 'Flash TEST' : 'Flash mock');
  check('invoice shows the same total', (await page.locator('#fc-inv-usd').innerText()) === expected, `${expected} vs ${await page.locator('#fc-inv-usd').innerText()}`);
  check('QR code drawn', (await page.locator('#fc-qr svg').count()) === 1);
  const firstId = (await admin('GET', '/orders')).body[0].id;
  check('the pay screen shows the order number', (await page.locator('#fc-inv-order').innerText()) === `Order ${firstId.toUpperCase()}`, await page.locator('#fc-inv-order').innerText());
  check('exactly one order placed, by Pay', orderPosts.length === 1, String(orderPosts.length));
  const fitInv = await fits(page);
  check('invoice fits the screen', fitInv === true, String(fitInv));
  const owHref = await page.getAttribute('#fc-open-wallet', 'href');
  const pr = owHref.replace(/^flash:\/\//, '');
  check('wallet link carries the invoice', /^flash:\/\/ln/.test(owHref) && /^ln/.test(pr));
  check('wallet link is built from the checked invoice, no fallback read from the page', /^ln[a-z0-9]{20,2000}$/i.test(pr) && (await page.getAttribute('#fc-open-wallet', 'data-fallback')) === null);
  // Press it twice: Flash first at once, lightning: about 1.5 s later because the page stayed visible, nothing more.
  const nav = await page.evaluate(async () => {
    const seen = [], t0 = Date.now(), b = document.getElementById('fc-open-wallet');
    window.fcNav = (u) => seen.push([u.split(':')[0], Date.now() - t0]);
    b.click(); b.click();
    const busy = b.getAttribute('aria-disabled');
    await new Promise((r) => setTimeout(r, 2200));
    window.fcNav = null;
    return { seen, busy, after: b.getAttribute('aria-disabled') };
  });
  check('Open wallet: Flash link first, lightning: after about 1.5 s, one press at a time', nav.seen.length === 2 && nav.seen[0][0] === 'flash' && nav.seen[0][1] < 300 && nav.seen[1][0] === 'lightning' && nav.seen[1][1] >= 1400 && nav.seen[1][1] < 2100 && nav.busy === 'true' && nav.after === null, JSON.stringify(nav));
  check('QR and Copy invoice stay after Open wallet', (await page.locator('#fc-qr svg').count()) === 1 && (await page.locator('#fc-copy').isVisible()) && (await page.locator('#fc-invoice').isVisible()) && !(await page.locator('#fc-alert').isVisible()));
  // In the app, Pay hands the invoice to the app (fake bridge). First the app takes over (the page goes hidden),
  // then an app that swallows the message: after about 3 s one line of help joins the QR and Copy.
  // The QR and Copy show in the app from the start, so the order can be paid from another wallet or phone.
  await page.evaluate(() => {
    window.__fcSent = [];
    window.ReactNativeWebView = { postMessage: (m) => window.__fcSent.push(m) };
    window.fcEmbed.on = true;
    document.documentElement.classList.add('fc-embed');
  });
  const embView = () => page.evaluate(() => ({
    qr: getComputedStyle(document.getElementById('fc-qr')).display !== 'none',
    copy: getComputedStyle(document.getElementById('fc-copy')).display !== 'none',
    help: (document.getElementById('fc-embed-help') || {}).textContent || '',
  }));
  const order0 = await page.evaluate(() => { const a = document.getElementById('fc-open-wallet').getBoundingClientRect(), q = document.getElementById('fc-qr').getBoundingClientRect(); return a.bottom <= q.top; });
  check('Pixel 5: in the app, Pay and Copy come before the QR', order0);
  const emb0 = await embView();
  check('embed: QR and Copy show beside Pay on the invoice in the app', emb0.qr && emb0.copy && !emb0.help, JSON.stringify(emb0));
  const embTook = await page.evaluate(async () => {
    document.getElementById('fc-open-wallet').click();
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
    await new Promise((r) => setTimeout(r, 3500));
    return window.__fcSent.length;
  });
  const emb1 = await embView();
  check('embed: when the app takes the payment, no help line is added', embTook === 1 && emb1.qr && emb1.copy && !emb1.help, JSON.stringify({ embTook, ...emb1 }));
  const embSwallow = await page.evaluate(async () => {
    const b = document.getElementById('fc-open-wallet');
    b.click(); b.click();
    const n = window.__fcSent.length;
    await new Promise((r) => setTimeout(r, 1500));
    const early = Boolean(document.getElementById('fc-embed-help'));
    await new Promise((r) => setTimeout(r, 2000));
    return { n, early };
  });
  const emb2 = await embView();
  check('embed: if the app does not take the payment, one line of help comes after about 3 s', embSwallow.n === 2 && !embSwallow.early && emb2.qr && emb2.copy && emb2.help === 'If Flash did not open the payment, scan or copy this invoice.', JSON.stringify({ ...embSwallow, ...emb2 }));
  const embAgain = await page.evaluate(() => {
    document.getElementById('fc-open-wallet').click();
    const last = JSON.parse(window.__fcSent[window.__fcSent.length - 1]);
    return { n: window.__fcSent.length, type: last.type, lines: document.querySelectorAll('#fc-embed-help').length };
  });
  const emb3 = await embView();
  check('embed: Pay sends again and the QR and Copy stay for this invoice', embAgain.n === 3 && embAgain.type === 'pay' && embAgain.lines === 1 && emb3.qr && emb3.copy, JSON.stringify(embAgain));
  // The app says it keeps orders on the phone; the paid screen then says where to find this one.
  await page.evaluate(() => window.fcEmbed.prefill({ savesOrders: true }));
  await shot(page, 'invoice-390');

  // Simulated payment
  const orders = (await admin('GET', '/orders')).body;
  const orderId = orders[0].id;
  if (REAL_FLASH) await admin('POST', `/orders/${orderId}/simulate-paid`);
  else await j('POST', `http://127.0.0.1:${P.flash}/__mock/pay`, { paymentRequest: pr });
  const paid = await until(async () => (await page.locator('#fc-paid').isVisible()) ? true : null, 12000);
  check('simulated payment moves the page to paid', Boolean(paid));
  check('Pixel rerun D: in the app, Track your order, the saved hint, then a quieter Done; no ring around the panel', await page.evaluate(() => { const d = [...document.querySelectorAll('#fc-paid > .fc-btn')].map((b) => b.id || b.textContent); return d.join('|') === 'fc-follow|Done' && document.getElementById('fc-follow-hint').previousElementSibling.id === 'fc-follow' && document.getElementById('fc-follow-hint').nextElementSibling.textContent === 'Done' && !document.getElementById('fc-follow-hint').nextElementSibling.classList.contains('fc-btn-dark') && getComputedStyle(document.getElementById('fc-paid')).outlineStyle === 'none'; }));
  check('Pixel run 4: in the app, Done is in view on Paid, above the order details', await page.evaluate(() => { const d = document.getElementById('fc-follow-hint').nextElementSibling.getBoundingClientRect(), m = document.getElementById('fc-paid-meta').getBoundingClientRect(); return d.bottom <= innerHeight && d.bottom <= m.top; }));
  check('paid in the app: the hint points to My card orders, not "keep this link"', (await page.locator('#fc-follow-hint').innerText()).includes('My card orders') && !/keep this link/i.test(await page.locator('#fc-paid').innerText()));
  const paidText = await page.locator('#fc-paid').innerText();
  check('paid: 25 cards read as eCash Cards', paidText.includes('your eCash Cards, pack them'));
  const shipTo = await page.evaluate(() => { const d = [...document.querySelectorAll('#fc-paid-meta dt')].find((x) => x.textContent === 'Ship to'); return d ? d.getBoundingClientRect().height : 0; });
  const oneLine = await page.evaluate(() => { const d = document.querySelector('#fc-paid-meta dt'); return d ? d.getBoundingClientRect().height : 0; });
  check('paid: "Ship to" stays on one line', shipTo > 0 && shipTo <= oneLine + 1, `${shipTo} vs ${oneLine}`);
  await page.evaluate(() => { window.fcEmbed.on = false; document.documentElement.classList.remove('fc-embed'); delete window.ReactNativeWebView; });
  await shot(page, 'paid-390');
  const mails1 = readOutbox().filter((m) => m.raw.includes(orderId));
  const mail = mails1.find((m) => m.to === 'card@getflash.io')?.raw || '';
  check('order email written to the outbox for card@getflash.io', mails1.filter((m) => m.to === 'card@getflash.io').length === 1 && mail.includes('12 Hope Road'));
  check('buyer gets the paid email', mails1.filter((m) => m.to === 'club@example.com').map((m) => m.subject).join() === `[TEST] eCash Card order ${orderId}: payment received`);

  // Label by API (Shippo test mode, here the mock)
  const lab = await admin('POST', `/orders/${orderId}/label`, { mode: 'api' });
  const tn = lab.body?.shipment?.trackingNumber;
  check('label bought by API', lab.status === 200 && Boolean(tn), tn || JSON.stringify(lab.body));
  const again = await admin('POST', `/orders/${orderId}/label`, { mode: 'api' });
  check('no second label for the same order', again.status === 409);

  // Status page and tracking webhooks
  // If sheet.js does not run, the page is one long form: every field and Pay shown, no dead sheet button
  const lf = await newPage(390);
  await lf.route('**/cards/sheet.js*', (r) => r.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await lf.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
  const lfs = await lf.evaluate(() => ({ long: document.body.classList.contains('fc-nosheet'), fields: ['fc-cards', 'fc-country', 'fc-name', 'fc-street1', 'fc-city', 'fc-email'].every((id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth; }), wide: document.documentElement.scrollWidth <= innerWidth }));
  check('without sheet.js: one long form, every field shown', lfs.long && lfs.fields && lfs.wide, JSON.stringify(lfs));
  check('without sheet.js: Pay shows and says Pay', (await lf.locator('#fc-pay').isVisible()) && (await lf.locator('#fc-pay-t').innerText()).startsWith('Pay'));
  await lf.context().close();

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
  // The pages show the number in capitals; a link retyped that way still opens the order.
  const upper = await j('GET', `${API}/orders/${orderId.toUpperCase()}`);
  check('order number in capitals: the lookup finds the order', upper.status === 200 && upper.body.id === orderId);
  await sp.goto(`${WEB}/cards/order/?id=${orderId.toUpperCase()}`, { waitUntil: 'networkidle' });
  check('order number in capitals: the status page opens the order', (await sp.locator('#fc-s-title').innerText()) === 'Delivered');
  const mixed = [...orderId].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('');
  await sp.goto(`${WEB}/cards/order/?id=${mixed}`, { waitUntil: 'networkidle' });
  check('order number in mixed case: the status page opens the order', (await sp.locator('#fc-s-title').innerText()) === 'Delivered');
  // A look-alike (the Kelvin sign lowercases to an ASCII k) must not open the order: the page checks ASCII first, as the service does.
  if (orderId.includes('k')) {
    const kelvin = orderId.replace('k', '\u212A');
    await sp.goto(`${WEB}/cards/order/?id=${encodeURIComponent(kelvin)}`, { waitUntil: 'networkidle' });
    check('look-alike order number: the status page does not open the order', (await sp.locator('#fc-s-title').innerText().catch(() => '')) !== 'Delivered');
    const lp = await newPage(390);
    const asked = [];
    lp.on('request', (r) => { if (r.url().includes('/api/cards/orders/')) asked.push(r.url()); });
    await lp.goto(`${WEB}/cards/?order=${encodeURIComponent(kelvin)}`, { waitUntil: 'networkidle' });
    check('look-alike order number: checkout does not look the order up', asked.length === 0, asked.join(' '));
    await lp.context().close();
  }
  const view = (await j('GET', `${API}/orders/${orderId}`)).body;
  check('public order data has no email or street', !JSON.stringify(view).includes('club@example.com') && !JSON.stringify(view).includes('Hope Road'));

  // A second order through the API: label by hand
  const q2 = (await j('POST', `${API}/quote`, { cards: 10, address: { country: 'US', name: 'Ana Ruiz', street1: '500 Market St', city: 'Oakland', state: 'CA', zip: '94607' } })).body;
  const o2 = await j('POST', `${API}/orders`, { cards: 10, organisation: 'Bay Builders', email: 'ana@example.com', address: { country: 'US', name: 'Ana Ruiz', street1: '500 Market St', city: 'Oakland', state: 'CA', zip: '94607' }, quoteId: q2.quoteId, rateId: q2.rates[0].id });
  check('API order with a US address', o2.status === 201 && o2.body.totals.totalCents === 10000 + q2.rates[0].shippingCents);

  // The design catalog: /config lists it, its artwork is on the site, and the price is the catalog's.
  {
    const conf = (await j('GET', `${API}/config`)).body;
    const def = (conf.designs || []).find((d) => d.id === conf.defaultDesign);
    check('config lists the card designs and a default that is on sale', Array.isArray(conf.designs) && conf.designs.length >= 1 && def && def.available && def.priceCents === conf.cardPriceCents, JSON.stringify(conf.designs));
    const art = await Promise.all((conf.designs || []).flatMap((d) => [d.image, d.imageWebp].filter(Boolean)).map(async (u) => { const r = await fetch(WEB + u); return r.ok && /^image\//.test(r.headers.get('content-type') || '') ? '' : u; }));
    check('every design\'s artwork is served by the site', art.length > 0 && art.every((x) => !x), art.filter(Boolean).join(' '));
    check('the order and its page name the design', o2.body.design && o2.body.design.id === conf.defaultDesign && o2.body.totals.cardPriceCents === def.priceCents, JSON.stringify(o2.body.design));
    const addr = { country: 'US', name: 'Ana Ruiz', street1: '500 Market St', city: 'Oakland', state: 'CA', zip: '94607' };
    const qd = await j('POST', `${API}/quote`, { cards: 3, design: conf.defaultDesign, address: addr });
    check('a quote for a named design carries its price', qd.status === 200 && qd.body.design.id === conf.defaultDesign && qd.body.cardsCents === 3 * def.priceCents);
    const qx = await j('POST', `${API}/quote`, { cards: 3, design: 'no-such-design', address: addr });
    check('an unknown design is refused on the quote', qx.status === 400 && Boolean(qx.body.fields && qx.body.fields.design), String(qx.status));
    const ox = await j('POST', `${API}/orders`, { cards: 3, design: 'no-such-design', organisation: '', email: 'ana@example.com', address: addr, quoteId: qd.body.quoteId, rateId: qd.body.rates[0].id });
    check('an unknown design is refused on the order', ox.status === 400 && Boolean(ox.body.fields && ox.body.fields.design), String(ox.status));
  }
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
  await sg.fill('#fc-country', ''); await sg.keyboard.type('United States'); await sg.keyboard.press('Enter');
  await sg.fill('#fc-name', 'Ana Ruiz'); await sg.fill('#fc-street1', '215 Clayton'); await sg.fill('#fc-city', 'San Fransisco');
  await sg.click('#fc-state'); await sg.keyboard.type('CA'); await sg.keyboard.press('Enter');
  await sg.fill('#fc-zip', '94117'); await sg.fill('#fc-org', 'Bay Builders'); await sg.fill('#fc-email', 'ana@example.com');
  await until(async () => (await sg.locator('#fc-rates .fc-rate').count()) >= 1);
  await pay(sg);
  const sgShown = await until(async () => (await sg.locator('#fc-suggest').isVisible()) ? await sg.locator('#fc-sg-theirs').innerText() : null);
  check('Pixel 6: with the address question showing, the sheet\'s own "Use this address" steps aside', await sg.locator('#fc-addr-done').isHidden());
  check('address check suggests a correction', Boolean(sgShown) && sgShown.includes('San Francisco') && sgShown.includes('215 Clayton St'), sgShown || 'none');
  await shot(sg, 'addr-suggest-390');
  await tap(sg, '#fc-sg-use');
  const changed = await until(async () => { const t = await sg.locator('#fc-alert').innerText(); return /total changed/.test(t) ? t : null; }, 15000);
  check('a suggestion that changes the total stops before the invoice and says so', Boolean(changed) && !(await sg.locator('#fc-invoice').isVisible()) && (await sg.inputValue('#fc-city')) === 'San Francisco', changed || 'no notice');
  await pay(sg);
  check('pressing Pay again goes to the invoice at the new total', Boolean(await until(async () => sg.locator('#fc-invoice').isVisible(), 15000)));
  await sg.click('#fc-back');
  await sg.fill('#fc-street1', '99999 Nowhere Blvd');
  await pay(sg);
  const bad = await until(async () => (await sg.locator('#fc-suggest').isVisible()) ? await sg.locator('#fc-sg-title').innerText() : null);
  check('address check: not found shows the reason', bad === 'We could not confirm this address' && (await sg.locator('#fc-sg-text').innerText()).includes('not present'));
  await shot(sg, 'addr-invalid-390');
  await tap(sg, '#fc-sg-keep');
  check('"Use it anyway" goes on to the invoice', Boolean(await until(async () => sg.locator('#fc-invoice').isVisible(), 15000)));
  await sg.close();

  // ---------------- admin page, 390 ----------------
  const ADDR_JM = { country: 'JM', name: 'Keisha Brown', street1: '12 Hope Road', city: 'Kingston', state: 'St. Andrew' };
  const qa = (await j('POST', `${API}/quote`, { cards: 40, address: ADDR_JM })).body;
  const oa = (await j('POST', `${API}/orders`, { cards: 40, organisation: 'Kingston Bitcoin Club', email: 'admin-flow@example.com', address: ADDR_JM, quoteId: qa.quoteId, rateId: qa.rates[0].id })).body;
  const ad = await newPage(390);
  await ad.goto(`${WEB}/cards/admin/`, { waitUntil: 'networkidle' });
  check('admin: noindex and sign-in first', (await ad.getAttribute('meta[name="robots"]', 'content')).includes('noindex') && await ad.locator('#ad-signin').isVisible());
  expect404 = true; // the wrong token below answers 401
  await ad.fill('#ad-token', 'wrong-token');
  await ad.click('#ad-signin-form button[type="submit"]');
  check('admin: a wrong token is refused', Boolean(await until(async () => (await ad.locator('#ad-signin-err').innerText()).includes('not accepted'))));
  expect404 = false;
  await ad.fill('#ad-token', ADMIN);
  await ad.click('#ad-signin-form button[type="submit"]');
  await until(async () => ad.locator('#ad-list').isVisible());
  check('admin: token kept in session storage only', (await ad.evaluate(() => sessionStorage.getItem('fcAdminToken'))) === ADMIN && (await ad.evaluate(() => localStorage.getItem('fcAdminToken'))) === null);
  check('admin: TEST badge', await until(async () => ad.locator('#ad-test').isVisible()) !== null);
  const rowA = ad.locator(`.ad-row a[data-id="${oa.id}"]`);
  check('admin: newest order first, awaiting payment', (await ad.locator('.ad-row a').first().getAttribute('data-id')) === oa.id && (await rowA.locator('.ad-status').innerText()) === 'Awaiting payment');
  await ad.click('.ad-chip[data-f="pack"]');
  const packIds = await ad.locator('.ad-row a').evaluateAll((els) => els.map((e) => e.dataset.id));
  check('admin: "To pack" filter leaves out the unpaid order', !packIds.includes(oa.id));
  await ad.click('.ad-chip[data-f="unpaid"]');
  check('admin: "Unpaid" filter shows the new order', await rowA.isVisible());
  await ad.click('.ad-chip[data-f="all"]');
  await ad.fill('#ad-search', 'kingston bitcoin');
  check('admin: search', (await ad.locator('.ad-row').count()) >= 1 && await rowA.isVisible());
  await ad.fill('#ad-search', '');
  await rowA.click();
  await until(async () => ad.locator('#ad-addr').isVisible());
  check('admin detail: what to pack and the full address', (await ad.locator('#ad-cards').innerText()) === '40' && (await ad.locator('#ad-addr').innerText()).includes('12 Hope Road') && (await ad.locator('#ad-addr').innerText()).includes('Jamaica'));
  await ad.click('#ad-sim-paid');
  check('admin: test payment marks it paid', Boolean(await until(async () => (await ad.locator('.ad-head .ad-status').innerText()) === 'Paid')));
  await shot(ad, 'admin-detail', true);
  await ad.click('#ad-buy');
  await ad.click('#ad-buy-yes');
  check('admin: label bought in Shippo (mock)', Boolean(await until(async () => (await ad.locator('.ad-head .ad-status').innerText()) === 'Label bought')));
  const tnA = await ad.locator('#ad-track-n').innerText();
  const pdf = await ad.getAttribute('#ad-label-pdf', 'href');
  check('admin: label PDF link opens Shippo\'s label_url in a new tab', pdf === `http://127.0.0.1:${P.shippo}/labels/${tnA}.pdf` && (await ad.getAttribute('#ad-label-pdf', 'target')) === '_blank');
  await ad.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed += 1; }; });
  await ad.click('#ad-slip-btn');
  check('admin: packing slip filled and printed', (await ad.evaluate(() => window.__printed)) === 1 && (await ad.locator('#sl-qty').textContent()) === '40' && (await ad.locator('#ad-slip').textContent()).includes('12 Hope Road'));
  await shot(ad, 'admin-label', true);
  await ad.click('#ad-drop');
  check('admin: dropped off', Boolean(await until(async () => (await ad.locator('.ad-head .ad-status').innerText()) === 'Dropped off')));
  await ad.click('#ad-t-transit');
  check('admin: test tracking, in transit', Boolean(await until(async () => (await ad.locator('.ad-head .ad-status').innerText()) === 'In transit')));
  await ad.click('#ad-t-delivered');
  check('admin: test tracking, delivered', Boolean(await until(async () => (await ad.locator('.ad-head .ad-status').innerText()) === 'Delivered')) && (await ad.locator('#ad-steps li.ad-done').count()) === 6);
  check('admin: the three buyer emails show as sent', (await ad.locator('#ad-mails li span').allInnerTexts()).every((x) => x.startsWith('Sent')));
  await shot(ad, 'admin-delivered', true);
  const buyerMails = readOutbox().filter((m) => m.to === 'admin-flow@example.com');
  check('outbox: paid, shipped, delivered, once each', buyerMails.map((m) => m.subject.replace(`[TEST] eCash Card order ${oa.id}: `, '')).join(', ') === 'payment received, shipped, delivered', buyerMails.map((m) => m.subject).join(' | '));
  check('outbox: the shipped email carries carrier and tracking number', buyerMails[1]?.raw.includes(`Tracking number: ${tnA}`) && buyerMails[1]?.raw.includes('Carrier: USPS'));
  check('outbox: one link each, the order page', buyerMails.every((m) => { const links = [...m.html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]); return links.length === 1 && links[0] === `${WEB}/cards/order/?id=${oa.id}`; }));
  check('outbox: no street address in buyer emails', buyerMails.every((m) => !m.raw.includes('12 Hope Road')));
  const svcLog = svc.log;
  check('service log carries no buyer email or street', !svcLog.includes('admin-flow@example.com') && !svcLog.includes('club@example.com') && !svcLog.includes('Hope Road'));
  await ad.goto(`${WEB}/cards/admin/#/`, { waitUntil: 'networkidle' });
  await until(async () => (await ad.locator('.ad-row').count()) > 2);
  await shot(ad, 'admin-list', true);
  if (SHOTS) {
    for (const [i, kind] of ['paid', 'shipped', 'delivered'].entries()) {
      await ad.setContent(buyerMails[i].html, { waitUntil: 'load' });
      await shot(ad, `email-${kind}`, true);
    }
  }
  await ad.close();

  // ---------------- desktop, 1440 ----------------
  if (SHOTS) {
    const d = await newPage(1440);
    await d.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await d.fill('#fc-cards', '25');
    await d.fill('#fc-country', ''); await d.keyboard.type('Jamaica'); await d.keyboard.press('Enter');
    await d.fill('#fc-name', 'Keisha Brown'); await d.fill('#fc-street1', '12 Hope Road'); await d.fill('#fc-city', 'Kingston'); await d.click('#fc-state'); await d.keyboard.type('St Andrew'); await d.keyboard.press('Enter');
    await d.fill('#fc-org', 'Kingston Bitcoin Club'); await d.click('#fc-addr-done'); await until(async () => !(await sheetOpen(d)), 5000);
    await d.fill('#fc-email', 'club@example.com');
    await until(async () => (await d.locator('#fc-rates .fc-rate').count()) === 2);
    await d.evaluate(() => window.scrollTo(0, 380));
    await shot(d, 'form-1440');
    await d.click('#fc-country'); await d.fill('#fc-country', 'n');
    await shot(d, 'picker-1440');
    await d.keyboard.press('Escape');
    await pay(d);
    await until(async () => d.locator('#fc-invoice').isVisible(), 15000);
    await shot(d, 'invoice-1440');
    const pr2 = (await d.getAttribute('#fc-open-wallet', 'href')).replace(/^(flash:\/\/|lightning:)/, '');
    const id2 = (await d.locator('#fc-inv-order').innerText()).replace(/^Order /, '').toLowerCase();
    if (REAL_FLASH) await admin('POST', `/orders/${id2}/simulate-paid`); else await j('POST', `http://127.0.0.1:${P.flash}/__mock/pay`, { paymentRequest: pr2 });
    check('desktop: the public site pays and shows Paid', Boolean(await until(async () => d.locator('#fc-paid').isVisible(), 12000)));
    check('desktop: outside the app the hint points to the email', (await d.locator('#fc-follow-hint').innerText()) === 'We emailed you this link too.');
    await shot(d, 'paid-1440');
    await d.goto(`${WEB}/cards/order/?id=${orderId}`, { waitUntil: 'networkidle' });
    await shot(d, 'status-delivered-1440');
    const l2 = (await admin('POST', `/orders/${id2}/label`, { mode: 'api' })).body.shipment.trackingNumber;
    await j('POST', `http://127.0.0.1:${P.shippo}/__mock/advance`, { trackingNumber: l2, status: 'TRANSIT', substatus: 'package_accepted', city: 'San Francisco', state: 'CA', country: 'US', date: '2026-12-03T17:20:00Z' });
    await d.goto(`${WEB}/cards/order/?id=${id2}`, { waitUntil: 'networkidle' });
    await shot(d, 'status-1440');
  }

  // Address suggestions while typing the street (canned answers: ADDRESS_SUGGEST_URL=mock).
  {
    const sp390 = await newPage(390);
    await sp390.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await sp390.fill('#fc-country', ''); await sp390.keyboard.type('Jamaica'); await sp390.keyboard.press('Enter');
    await sp390.fill('#fc-name', 'Keisha Brown');
    await sp390.click('#fc-street1'); await wait(300);
    await sp390.keyboard.type('12 Hop', { delay: 40 });
    const shown = await until(async () => (await sp390.locator('#fc-street1-list [role="option"]').count()) >= 1 && sp390.locator('#fc-asug').isVisible(), 5000);
    const opts = await sp390.locator('#fc-street1-list [role="option"]').allInnerTexts();
    check('suggestions: list under the street field after typing', Boolean(shown) && opts[0] === '12 Hope Road, Kingston, St. Andrew' && opts.length <= 4, opts.join(' | '));
    check('suggestions: OpenStreetMap credit shown', (await sp390.locator('#fc-asug .fc-credit').innerText()).includes('OpenStreetMap contributors'));
    check('suggestions: combobox says it is open', (await sp390.getAttribute('#fc-street1', 'aria-expanded')) === 'true');
    check('Pixel rerun E: an open suggestion list hides "Use this address"', await sp390.locator('#fc-addr-done').isHidden());
    const fitS = await sp390.evaluate(() => ({ w: document.documentElement.scrollWidth <= innerWidth, list: document.getElementById('fc-street1-list').getBoundingClientRect().bottom <= innerHeight }));
    check('suggestions: open list fits one screen at 390x844', fitS.w && fitS.list, JSON.stringify(fitS));
    if (process.env.SUGGEST_SHOTS) await sp390.screenshot({ path: path.join(process.env.SUGGEST_SHOTS, 's6-suggest-390.png') });
    await sp390.keyboard.press('Escape');
    check('suggestions: Escape closes the list', !(await sp390.locator('#fc-asug').isVisible()) && (await sheetOpen(sp390)));
    await sp390.keyboard.type('e', { delay: 40 });
    await until(async () => sp390.locator('#fc-asug').isVisible(), 5000);
    await sp390.keyboard.press('ArrowDown');
    check('suggestions: arrow key marks an option', (await sp390.getAttribute('#fc-street1', 'aria-activedescendant')) === 'fc-sug-0');
    await sp390.keyboard.press('Enter');
    await until(async () => sp390.evaluate(() => document.activeElement.id === 'fc-street2'), 3000);
    const filled = { street: await sp390.inputValue('#fc-street1'), city: await sp390.inputValue('#fc-city'), state: await sp390.inputValue('#fc-state') };
    const lands = await sp390.evaluate(() => ({ focus: document.activeElement.id, open: window.fcSheet.isOpen(), sum: document.getElementById('fc-locsum-t').textContent, loc: document.getElementById('fc-loc').hidden }));
    check('suggestions: a complete pick lands on the apartment field, sheet still open, town as one line', lands.focus === 'fc-street2' && lands.open && lands.loc && lands.sum.includes('Kingston'), JSON.stringify(lands));
    check('suggestions: Enter picks, fills street (house number kept), town and parish', filled.street === '12 Hope Road' && filled.city === 'Kingston' && filled.state === 'St. Andrew', JSON.stringify(filled));
    if (process.env.SUGGEST_SHOTS) await sp390.screenshot({ path: path.join(process.env.SUGGEST_SHOTS, 's6-filled-390.png') });
    // Enter with the list closed is "Use this address": the sheet closes, and nothing is ordered.
    const sgPosts = [];
    sp390.on('request', (r) => { if (r.method() === 'POST' && /\/api\/cards\/orders$/.test(r.url())) sgPosts.push(r.url()); });
    await sp390.focus('#fc-street2');
    await sp390.keyboard.press('Enter');
    check('suggestions: Enter with the list closed is "Use this address", not Pay', Boolean(await until(async () => !(await sheetOpen(sp390)), 5000)) && sgPosts.length === 0 && (await sp390.locator('#fc-invoice').isHidden()));
    const bad = await j('GET', `${API}/address-suggest?country=KP&q=Main%20Street`);
    check('suggestions: unknown country refused', bad.status === 400);
    await sp390.context().close();
  }

  // Embed mode (?embed=flash) needs the app's WebView bridge. In a normal
  // browser a stranger's flag is ignored: no embedded look, nothing stored,
  // QR and Copy shown as on the web.
  {
    const eb = await newPage(390);
    await eb.goto(`${WEB}/cards/?embed=flash&theme=dark`, { waitUntil: 'networkidle' });
    const plain = await eb.evaluate(() => ({
      cls: document.documentElement.classList.contains('fc-embed'),
      on: Boolean(window.fcEmbed && window.fcEmbed.on),
      stored: sessionStorage.getItem('fcEmbed'),
      theme: sessionStorage.getItem('fcEmbedTheme'),
    }));
    check('embed: flag without the app bridge is ignored', !plain.cls && !plain.on);
    check('embed: flag without the app bridge stores nothing', plain.stored === null && plain.theme === null);
    const qrRule = await eb.evaluate(() => {
      const probe = document.createElement('div'); probe.id = 'fc-qr'; document.body.appendChild(probe);
      const hidden = getComputedStyle(probe).display === 'none'; probe.remove(); return hidden;
    });
    check('embed: QR is not hidden without the app bridge', qrRule === false);
    await eb.context().close();

    const ea = await newPage(390);
    const sent = [];
    await ea.exposeFunction('__fcSent', (m) => sent.push(m));
    await ea.addInitScript(() => { window.ReactNativeWebView = { postMessage: (m) => window.__fcSent(m) }; });
    await ea.goto(`${WEB}/cards/?embed=flash&theme=dark`, { waitUntil: 'networkidle' });
    const app = await ea.evaluate(() => ({
      cls: document.documentElement.classList.contains('fc-embed'),
      theme: document.documentElement.getAttribute('data-fc-theme'),
      stored: sessionStorage.getItem('fcEmbed'),
    }));
    check('embed: with the app bridge the embedded look is on', app.cls && app.theme === 'dark' && app.stored === 'flash');
    await until(async () => sent.length > 0, 3000).catch(() => {});
    const types = sent.map((m) => { try { return JSON.parse(m).type; } catch (e) { return 'bad'; } });
    check('embed: the page sends only known messages', types.length > 0 && types.every((t) => ['nav', 'order', 'pay', 'close'].includes(t)), types.join(','));
    // Prefill from the app: only empty fields, only the app's region; a buyer's own typing is never replaced.
    const pre0 = await ea.evaluate(() => ({ country: document.getElementById('fc-country-code').value, email: document.getElementById('fc-email').value }));
    check('embed: no country guessed before the app hands its region', pre0.country === '' && pre0.email === '', JSON.stringify(pre0));
    await ea.evaluate(() => window.fcEmbed.prefill({ email: 'buyer@example.com', country: 'JM', savesOrders: true }));
    const pre1 = await ea.evaluate(() => ({ country: document.getElementById('fc-country-code').value, email: document.getElementById('fc-email').value }));
    check('embed: prefill fills the email and the country', pre1.country === 'JM' && pre1.email === 'buyer@example.com', JSON.stringify(pre1));
    await ea.fill('#fc-email', 'other@example.com');
    await ea.evaluate(() => window.fcEmbed.prefill({ email: 'buyer@example.com', country: 'US', bogus: '<b>' }));
    const pre2 = await ea.evaluate(() => document.getElementById('fc-email').value);
    check('embed: a later prefill never replaces what the buyer typed', pre2 === 'other@example.com', pre2);
    await ea.context().close();

    // The public site: a country guessed from the browser language, and the prefill does nothing.
    const pub = await newPage(390);
    await pub.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    check('public site: a country guessed from the browser language', (await pub.inputValue('#fc-country-code')) === 'US', await pub.inputValue('#fc-country-code'));
    check('public site: prefill is ignored outside the app', await pub.evaluate(() => { if (window.fcEmbed && window.fcEmbed.prefill) window.fcEmbed.prefill({ email: 'x@example.com' }); return document.getElementById('fc-email').value === ''; }));
    await pub.context().close();
  }

  // Two designs: the picker shows both, the price is the chosen design's, and the quote names it.
  {
    const dp = await newPage(390);
    const quotes = [];
    dp.on('request', (r) => { if (r.method() === 'POST' && /\/api\/cards\/quote$/.test(r.url())) { try { quotes.push(JSON.parse(r.postData() || '{}')); } catch {} } });
    await dp.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    const tiles = await dp.locator('#fc-dtiles .fc-dtile').count();
    check('designs: two tiles in the picker', tiles === 2 && (await dp.locator('#fc-designs').isVisible()), String(tiles));
    await dp.fill('#fc-cards', '3');
    const before = await until(async () => ((await total(dp)) === usd(3 * unit) ? await total(dp) : null), 4000);
    await dp.click('#fc-dtiles .fc-dtile[data-id="e2e-midnight"]');
    const dsub = await until(async () => ((await total(dp)) !== before ? await total(dp) : null), 4000);
    check('designs: choosing the other design uses its price', dsub === usd(3 * (unit + 500)), `${before} -> ${dsub}`);
    check('designs: the per-card price follows the design', (await dp.locator('#fc-each').innerText()).includes(usd(unit + 500)), await dp.locator('#fc-each').innerText());
    await dp.click('#fc-ship-row');
    await dp.fill('#fc-country', ''); await dp.keyboard.type('United States'); await dp.keyboard.press('Enter');
    await dp.fill('#fc-name', 'Ana Ruiz'); await dp.fill('#fc-street1', '500 Market St'); await dp.fill('#fc-city', 'Oakland');
    await dp.click('#fc-state'); await dp.keyboard.type('CA'); await dp.keyboard.press('Enter');
    await dp.fill('#fc-zip', '94607');
    await dp.click('#fc-addr-done');
    await until(async () => (await dp.locator('#fc-dock-lbl').innerText()) === 'Total', 8000);
    check('designs: the quote names the chosen design', quotes.length > 0 && quotes[quotes.length - 1].design === 'e2e-midnight', JSON.stringify(quotes.map((q) => q.design)));
    await shot(dp, 'designs-390');
    await dp.context().close();
  }

  // ---------------- review of ff5c596: one browser check per finding ----------------
  expectStatus = /status of 40[09]/;
  const ADDR_US = async (p) => {
    await p.fill('#fc-country', ''); await p.keyboard.type('United States'); await p.keyboard.press('Enter');
    await p.fill('#fc-name', 'Ana Ruiz'); await p.fill('#fc-street1', '500 Market St'); await p.fill('#fc-city', 'Oakland');
    await p.click('#fc-state'); await p.keyboard.type('CA'); await p.keyboard.press('Enter');
    await p.fill('#fc-zip', '94607');
    await p.click('#fc-addr-done');
    await until(async () => !(await sheetOpen(p)) && (await p.locator('#fc-dock-lbl').innerText()) === 'Total', 8000);
  };
  const posts = (p) => { const list = []; p.on('request', (r) => { if (r.method() === 'POST' && /\/api\/cards\/orders$/.test(r.url())) list.push(r.url()); }); return list; };
  // Leave the page for two minutes and come back (the clock moves on, nothing waits).
  const awayAndBack = (p) => p.evaluate(async () => {
    const real = Date.now;
    const set = (h) => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => h }); document.dispatchEvent(new Event('visibilitychange')); };
    set(true);
    Date.now = () => real() + 120000;
    set(false);
    delete document.hidden;
    await new Promise((r) => setTimeout(r, 1200));
    Date.now = real;
  }).catch(() => 'reloaded');
  {
    // 1: an unchanged page does not reload when it comes back to the front
    const r1 = await newPage(390, '10.9.0.1');
    await r1.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await r1.fill('#fc-cards', '7');
    await r1.evaluate(() => { window.__stay = 1; });
    await awayAndBack(r1);
    check('review 1: an unchanged page keeps the form when it comes back to the front', (await r1.evaluate(() => window.__stay === 1).catch(() => false)) && (await r1.inputValue('#fc-cards')) === '7');
    // ...and a page whose assets changed does reload
    await r1.route(/\/cards\/(\?.*)?$/, async (route) => { const res = await route.fetch(); const body = (await res.text()).replace(/sheet\.js\?v=[^"]+/, 'sheet.js?v=deploy2'); await route.fulfill({ response: res, body }); });
    await awayAndBack(r1);
    await until(async () => (await r1.evaluate(() => window.__stay).catch(() => 1)) === undefined, 4000);
    check('review 1: after a deploy the page reloads when it comes back', (await r1.evaluate(() => window.__stay).catch(() => 1)) === undefined);
    // 5: never while Pay is in flight
    await r1.waitForLoadState('networkidle');
    await r1.evaluate(() => { window.__stay = 1; document.getElementById('fc-pay').setAttribute('aria-busy', 'true'); });
    await awayAndBack(r1);
    check('review 5: no reload while Pay is in flight', (await r1.evaluate(() => window.__stay === 1).catch(() => false)));
    await r1.context().close();
  }
  {
    // 2: closing the sheet on an address question leaves nothing that can place an order later
    const r2 = await newPage(390, '10.9.0.2');
    const p2 = posts(r2);
    await r2.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await r2.fill('#fc-country', ''); await r2.keyboard.type('United States'); await r2.keyboard.press('Enter');
    await r2.fill('#fc-name', 'Ana Ruiz'); await r2.fill('#fc-street1', '215 Clayton'); await r2.fill('#fc-city', 'San Fransisco');
    await r2.click('#fc-state'); await r2.keyboard.type('CA'); await r2.keyboard.press('Enter');
    await r2.fill('#fc-zip', '94117');
    await r2.fill('#fc-email', 'ana@example.com');
    await until(async () => (await r2.locator('#fc-rates .fc-rate').count()) >= 1);
    await pay(r2);
    await until(async () => r2.locator('#fc-suggest').isVisible(), 8000);
    // Back in the app closes the sheet without an answer (fcEmbed.onBack calls fcSheet.close()).
    await r2.evaluate(() => window.fcSheet.close());
    check('review 2: closing the sheet hides the address question', await r2.evaluate(() => document.getElementById('fc-suggest').hidden));
    await r2.click('#fc-plus');
    await r2.click('#fc-ship-row');
    await until(() => sheetOpen(r2), 2000);
    // Before the fix the old question was still there: "Keep mine" then placed an order with no Pay press.
    if (await r2.locator('#fc-sg-keep').isVisible()) await r2.locator('#fc-sg-keep').click();
    await wait(1500);
    check('review 2: answering the question later places no order without Pay', p2.length === 0 && (await r2.locator('#fc-invoice').isHidden()), String(p2.length));
    await r2.context().close();
  }
  {
    // 3: after a 409, a quick second Pay does not order at a price not yet on screen
    const r3 = await newPage(390, '10.9.0.3');
    const p3 = posts(r3);
    await r3.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await r3.fill('#fc-email', 'ana@example.com');
    await ADDR_US(r3);
    const shown = await total(r3);
    let first = true;
    await r3.route('**/api/cards/orders', async (route) => {
      if (route.request().method() !== 'POST' || !first) return route.fallback();
      first = false;
      // The price moves: every quote from now on is a dollar more, and takes a moment.
      await r3.route('**/api/cards/quote', async (q) => { const res = await q.fetch({ headers: { ...q.request().headers(), 'x-forwarded-for': '10.9.0.3' } }); const b = await res.json(); (b.rates || []).forEach((r) => { r.totalCents += 100; }); await wait(1500); await q.fulfill({ response: res, json: b }); });
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'The price changed.' }) });
    });
    await pay(r3);
    await until(async () => /price changed/.test(await r3.locator('#fc-alert').innerText()), 5000);
    await pay(r3);
    const msg = await until(async () => { const t = await r3.locator('#fc-alert').innerText(); return /total changed/.test(t) ? t : null; }, 8000);
    check('review 3: a quick second Pay after a 409 stops and shows the new total first', Boolean(msg) && p3.length === 1 && (await r3.locator('#fc-invoice').isHidden()), `${shown} -> ${msg} (${p3.length} posts)`);
    await r3.context().close();
  }
  {
    // 4: a design taken off sale while the page is open
    const dp = await newPage(390, '10.9.0.4');
    await dp.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await dp.fill('#fc-cards', '3');
    await dp.click('#fc-dtiles .fc-dtile[data-id="e2e-midnight"]');
    await dp.fill('#fc-email', 'ana@example.com');
    await ADDR_US(dp);
    const full = JSON.parse(fs.readFileSync(DESIGNS_FILE, 'utf8'));
    fs.writeFileSync(DESIGNS_FILE, JSON.stringify({ ...full, designs: full.designs.filter((d) => d.id !== 'e2e-midnight') }));
    svc.kill('SIGHUP');
    await until(async () => ((await j('GET', `${API}/config`)).body.designs || []).length === 1, 5000);
    await pay(dp);
    const said = await until(async () => { const t = await dp.locator('#fc-alert').innerText(); return t && !/fields? needs? a fix/.test(t) ? t : null; }, 8000);
    const back = await until(async () => (await dp.locator('#fc-designs').isHidden()) && (await dp.locator('#fc-each').innerText()).includes(usd(unit)), 8000);
    check('review 4: a design off sale says so and falls back to one on sale', Boolean(said) && Boolean(back) && (await dp.locator('#fc-invoice').isHidden()), said || 'no message');
    const rePriced = await until(async () => (await dp.locator('#fc-dock-lbl').innerText()) === 'Total' && (await dp.locator('#fc-pay-t').innerText()) === `Pay ${await total(dp)}`, 8000);
    check('review 4: the page prices the fallback design and Pay works again', Boolean(rePriced));
    await pay(dp);
    check('review 4: Pay then places the order', Boolean(await until(async () => dp.locator('#fc-invoice').isVisible(), 12000)));
    fs.writeFileSync(DESIGNS_FILE, JSON.stringify(full));
    svc.kill('SIGHUP');
    await dp.context().close();
  }
  {
    // 6: in the app, the invoice is not handed to the app after the buyer backed out
    const run = async (backOut) => {
      const e6 = await newPage(390, backOut ? '10.9.0.6' : '10.9.0.5');
      const sent = [];
      await e6.exposeFunction('__fcSent', (m) => sent.push(m));
      await e6.addInitScript(() => { window.ReactNativeWebView = { postMessage: (m) => window.__fcSent(m) }; });
      await e6.goto(`${WEB}/cards/?embed=flash&theme=light`, { waitUntil: 'networkidle' });
      await e6.evaluate(() => window.fcEmbed.prefill({ email: 'ana@example.com' }));
      await ADDR_US(e6);
      await e6.route('**/api/cards/orders', async (route) => { if (route.request().method() === 'POST') await wait(1200); await route.fallback(); });
      await pay(e6);
      if (backOut) {
        await wait(300);
        const navs = sent.map((m) => JSON.parse(m)).filter((m) => m.type === 'nav');
        // The app's rule (card-order-screen onBack): with canGoBack false it leaves without asking the page.
        if (navs.length && navs[navs.length - 1].canGoBack) await e6.evaluate(() => window.fcEmbed.back());
        else sent.push(JSON.stringify({ type: 'app-left-without-asking' }));
      }
      await until(async () => (sent.some((m) => JSON.parse(m).type === 'order') && (!backOut || sent.some((m) => JSON.parse(m).type === 'close'))) || sent.some((m) => JSON.parse(m).type === 'app-left-without-asking'), 8000);
      await wait(500);
      const types = sent.map((m) => JSON.parse(m).type);
      await e6.context().close();
      return types;
    };
    const stayed = await run(false);
    check('review 6: in the app, a new order\'s invoice goes to the app by itself', stayed.includes('pay'), stayed.join(','));
    const left = await run(true);
    check('review 6: after Back during Pay, the invoice is not handed to the app', left.includes('close') && !left.includes('pay'), left.join(','));
    check('Pixel 1: Back during Pay still hands the new order to the app before closing (My card orders)', left.includes('order') && left.lastIndexOf('close') > left.indexOf('order'), left.join(','));
    check('Pixel rerun 1: while Pay is in flight the page tells the app it can go back, so the app asks it', !left.includes('app-left-without-asking'), left.join(','));
  }

  {
    // Pixel rerun A: Back from the invoice, then Pay with nothing changed, returns to the same open order
    const ra = await newPage(390, '10.9.0.8');
    const pa = posts(ra);
    await ra.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await ra.fill('#fc-email', 'ana@example.com');
    await ADDR_US(ra);
    await pay(ra);
    await until(async () => ra.locator('#fc-invoice').isVisible(), 10000);
    const first = await ra.locator('#fc-inv-order').innerText();
    await ra.click('#fc-back');
    await until(async () => (await ra.locator('#fc-dock-lbl').innerText()) === 'Total' && !(await ra.locator('#fc-sum').getAttribute('class')).includes('fc-updating'), 8000);
    await pay(ra);
    await until(async () => ra.locator('#fc-invoice').isVisible(), 10000);
    const again = await ra.locator('#fc-inv-order').innerText();
    check('Pixel rerun A: Pay after Back with nothing changed reopens the same order, no second order, no price warning', again === first && pa.length === 1 && !/price changed/i.test(await ra.locator('#fc-alert').innerText()), `${first} / ${again} / ${pa.length} posts`);
    // Pixel run 4: the rates call fails between Back and Pay (fallback table, another service picked by the page):
    // Pay still returns to the open order, no second create-order POST.
    await ra.click('#fc-back');
    await j('POST', `http://127.0.0.1:${P.shippo}/__mock/fail`, { on: true });
    await until(async () => (await ra.locator('#fc-notice').isVisible()) && !(await ra.locator('#fc-sum').getAttribute('class')).includes('fc-updating'), 8000);
    await pay(ra);
    await until(async () => ra.locator('#fc-invoice').isVisible(), 10000);
    const afterFail = await ra.locator('#fc-inv-order').innerText();
    await j('POST', `http://127.0.0.1:${P.shippo}/__mock/fail`, { on: false });
    check('Pixel run 4: a failed rates call between Back and Pay still reopens the open order', afterFail === first && pa.length === 1, `${first} / ${afterFail} / ${pa.length} posts`);
    // Back during the check that reopens the open order (embed): it closes, and leaves no "close after Pay" behind.
    await ra.click('#fc-back');
    const leftover = await ra.evaluate(async () => {
      const sent = []; window.ReactNativeWebView = { postMessage: (m) => sent.push(JSON.parse(m).type) }; window.fcEmbed.on = true;
      const real = window.fetch.bind(window);
      window.fetch = (u, o) => (/\/orders\/[a-z0-9]+$/.test(String(u)) ? new Promise((r) => setTimeout(r, 800)).then(() => real(u, o)) : real(u, o));
      document.getElementById('fc-pay').click();
      await new Promise((r) => setTimeout(r, 200));
      window.fcEmbed.back();
      await new Promise((r) => setTimeout(r, 1500));
      window.fetch = real; window.fcEmbed.on = false; delete window.ReactNativeWebView;
      // A failed check keeps the open order: no second order on a network blip.
      window.fetch = (u, o) => (/\/orders\/[a-z0-9]+$/.test(String(u)) ? Promise.reject(new TypeError('offline')) : real(u, o));
      document.getElementById('fc-pay').click();
      await new Promise((r) => setTimeout(r, 600));
      window.fetch = real;
      sent.push(document.getElementById('fc-alert').textContent.includes('could not reach') ? 'alert' : 'no-alert');
      return sent;
    });
    check('Pixel rerun A: Back while reopening the open order closes, once', leftover.filter((t) => t === 'close').length === 1 && !leftover.includes('pay') && !leftover.includes('order'), leftover.join(','));
    check('Pixel rerun A: if reopening fails, no second order, the next Pay tries again', leftover.includes('alert') && pa.length === 1, `${leftover.join(',')} / ${pa.length} posts`);
    if (await ra.locator('#fc-invoice').isVisible()) await ra.click('#fc-back');
    await ra.click('#fc-plus');
    await until(async () => !(await ra.locator('#fc-sum').getAttribute('class')).includes('fc-updating') && (await ra.locator('#fc-dock-lbl').innerText()) === 'Total', 8000);
    await wait(400);
    await pay(ra);
    await until(async () => ra.locator('#fc-invoice').isVisible(), 10000);
    const changed = await ra.locator('#fc-inv-order').innerText();
    check('Pixel rerun A: after a change, Pay places a new order at the new total and stays on it', changed !== first && pa.length === 2 && (await ra.locator('#fc-invoice').isVisible()) && !/price changed/i.test(await ra.locator('#fc-alert').innerText()), `${changed} / ${pa.length} posts`);
    await ra.context().close();
  }
  {
    // Review of 778cc46: a hand-picked service the page later replaces by itself no longer counts as picked, so Pay
    // does not reopen an order at a total the form no longer shows.
    const rk = await newPage(390, '10.9.0.9');
    const pk = posts(rk);
    await rk.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await rk.fill('#fc-email', 'ana@example.com');
    await ADDR_US(rk);
    await until(async () => (await rk.locator('#fc-rates .fc-rate').count()) === 2, 8000);
    await rk.click('#fc-rates label.fc-rate:nth-of-type(2)');
    await pay(rk);
    await until(async () => rk.locator('#fc-invoice').isVisible(), 10000);
    const firstOrder = await rk.locator('#fc-inv-order').innerText(), firstTotal = await rk.locator('#fc-inv-usd').innerText();
    await rk.click('#fc-back');
    await rk.fill('#fc-country', ''); await rk.keyboard.type('Canada'); await rk.keyboard.press('Enter');
    await wait(300);
    await rk.fill('#fc-country', ''); await rk.keyboard.type('United States'); await rk.keyboard.press('Enter');
    await rk.fill('#fc-city', 'Oakland');
    await rk.click('#fc-state'); await rk.keyboard.type('CA'); await rk.keyboard.press('Enter');
    await rk.fill('#fc-zip', '94607');
    await rk.click('#fc-addr-done');
    await until(async () => !(await sheetOpen(rk)) && (await rk.locator('#fc-dock-lbl').innerText()) === 'Total' && !(await rk.locator('#fc-sum').getAttribute('class')).includes('fc-updating'), 8000);
    await wait(400);
    const formTotal = await total(rk);
    await pay(rk);
    await until(async () => rk.locator('#fc-invoice').isVisible(), 10000);
    const secondOrder = await rk.locator('#fc-inv-order').innerText(), secondTotal = await rk.locator('#fc-inv-usd').innerText();
    check('review 778cc46: after the page re-chooses delivery, Pay places a new order at the total on the form', formTotal !== firstTotal && secondOrder !== firstOrder && pk.length === 2 && secondTotal === formTotal, `${firstOrder} ${firstTotal} -> form ${formTotal} -> ${secondOrder} ${secondTotal} (${pk.length} posts)`);
    await rk.context().close();
  }
  {
    // Pixel 2: an unpaid order opened again (status page, My card orders) can still be paid
    const addr = { country: 'US', name: 'Ana Ruiz', street1: '500 Market St', city: 'Oakland', state: 'CA', zip: '94607' };
    const q = (await j('POST', `${API}/quote`, { cards: 2, address: addr }, { 'x-forwarded-for': '10.9.0.7' })).body;
    const o = (await j('POST', `${API}/orders`, { cards: 2, organisation: '', email: 'ana@example.com', address: addr, quoteId: q.quoteId, rateId: q.rates[0].id }, { 'x-forwarded-for': '10.9.0.7' })).body;
    const rp = await newPage(390, '10.9.0.7');
    await rp.goto(`${WEB}/cards/order/?id=${o.id}`, { waitUntil: 'networkidle' });
    check('Pixel 2: the status page of an unpaid order offers Pay now', (await rp.locator('#fc-s-title').innerText()) === 'Waiting for payment' && (await rp.locator('#fc-s-pay').isVisible()));
    await rp.click('#fc-s-pay');
    const back = await until(async () => (await rp.locator('#fc-invoice').isVisible()) ? await rp.locator('#fc-inv-order').innerText() : null, 10000);
    check('Pixel 2: Pay now opens that order\'s invoice, QR and Copy', back === `Order ${o.id.toUpperCase()}` && (await rp.locator('#fc-qr svg').count()) === 1 && (await rp.locator('#fc-copy').isVisible()), back || 'no invoice');
    await rp.click('#fc-back');
    await rp.waitForURL(/\/cards\/order\/\?id=/, { timeout: 8000 }).catch(() => {});
    check('Pixel rerun B: Back from a Pay now invoice returns to the order\'s page', rp.url().includes(`/cards/order/?id=${o.id}`), rp.url());
    // Past the pay window by the service's clock, Pay now goes away at once.
    await rp.route(`${WEB}/api/cards/orders/${o.id}`, async (route) => { const res = await route.fetch(); const b = await res.json(); b.payment.now = new Date(Date.parse(b.payment.payUntil) + 1000).toISOString(); await route.fulfill({ response: res, json: b }); });
    await rp.reload({ waitUntil: 'networkidle' });
    check('Pixel rerun: past the pay window the page says the invoice expired, no Pay now', (await rp.locator('#fc-s-pay').isHidden()) && (await rp.locator('#fc-s-title').innerText()) === 'Invoice expired');
    await rp.unroute(`${WEB}/api/cards/orders/${o.id}`);
    await rp.reload({ waitUntil: 'networkidle' });
    await rp.click('#fc-s-pay');
    await until(async () => rp.locator('#fc-invoice').isVisible(), 10000);
    const pr3 = (await rp.getAttribute('#fc-open-wallet', 'href')).replace(/^(flash:\/\/|lightning:)/, '');
    if (REAL_FLASH) await admin('POST', `/orders/${o.id}/simulate-paid`); else await j('POST', `http://127.0.0.1:${P.flash}/__mock/pay`, { paymentRequest: pr3 });
    check('Pixel 2: paying it there shows Paid', Boolean(await until(async () => rp.locator('#fc-paid').isVisible(), 12000)));
    await rp.goto(`${WEB}/cards/order/?id=${o.id}`, { waitUntil: 'networkidle' });
    check('Pixel 2: once paid, the status page no longer offers Pay now', (await rp.locator('#fc-s-pay').isHidden()) && (await rp.locator('#fc-s-title').innerText()) === 'Order placed');
    await rp.context().close();
  }
  expectStatus = null;
  // Third-party hosts the site chrome loads (jQuery, GSAP, price feeds) can be unreachable where this runs;
  // a failed load there, and the site chrome's own error when jQuery is missing, are not the checkout's.
  const thirdPartyDown = errors.some((e) => /ERR_(TUNNEL_CONNECTION_FAILED|NAME_NOT_RESOLVED)/.test(e) && /@https:\/\/code\.jquery\.com\//.test(e));
  const own = errors.filter((e) => !/btc|coingecko|price|ERR_NAME_NOT_RESOLVED/i.test(e)
    && !(/ERR_TUNNEL_CONNECTION_FAILED/.test(e) && !e.includes('@' + WEB))
    && !(thirdPartyDown && /pageerror \$ is not defined .*\/js\/core\//.test(e)));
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
