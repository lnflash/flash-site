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
    FLASH_API_KEY: REAL_FLASH ? (process.env.FLASH_API_KEY || '') : 'e2e-mock-key',
    FLASH_WALLET_ID: REAL_FLASH ? process.env.FLASH_WALLET_ID : 'mock-usd-wallet',
    ADDRESS_SUGGEST_URL: 'mock',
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
    page.on('console', (m) => { if (m.type() === 'error' && !(expect404 && /40[14]/.test(m.text()))) errors.push(`${width}: console ${m.text()}`); });
    page.on('requestfailed', (r) => { if (r.url().startsWith(WEB)) errors.push(`${width}: requestfailed ${r.url()}`); });
    // Steps not on screen are inert. A field there is reached as a buyer reaches it: its step comes forward first.
    for (const m of ['fill', 'click', 'focus', 'check']) {
      const orig = page[m].bind(page);
      page[m] = async (sel, ...a) => {
        const moved = await page.evaluate((s) => { const el = document.querySelector(s); return Boolean(el && window.fcSteps && el.closest('.fc-pane[inert]') && window.fcSteps.reveal(el) !== -1); }, sel).catch(() => false);
        if (moved) await wait(700);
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
  const stepOf = (p) => p.evaluate(() => Number(document.body.dataset.step));
  // A control on another step: focus brings its step forward; wait for the slide, then press it.
  async function tap(p, sel) { await p.focus(sel); await wait(700); await p.locator(sel).click(); }
  // Pay sits on the last step: a field there brings its step forward, then Pay.
  async function pay(p) {
    await p.focus('#fc-email');
    await until(async () => (await stepOf(p)) === 5 && (await p.locator('#fc-pay').isVisible()), 3000);
    await wait(700);
    await p.click('#fc-pay');
  }
  // One screen: no page scroll either way, and every visible control at least 12 px inside the screen edges.
  const fits = (p) => p.evaluate(() => {
    const w = innerWidth, h = innerHeight, de = document.documentElement;
    const bad = [...document.querySelectorAll('#fc-order input:not([type=hidden]), #fc-order button, #fc-badge, #fc-sum, #fc-order a.fc-btn')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (!r.width || el.closest('[hidden]') || el.closest('.fc-hp') || getComputedStyle(el).visibility === 'hidden') return false;
      const pane = el.closest('.fc-pane');
      if (pane && !pane.classList.contains('fc-cur')) return false;
      return r.left < 12 || r.right > w - 12;
    }).map((el) => el.id || el.className);
    return de.scrollWidth <= w && de.scrollHeight <= h && !bad.length ? true : JSON.stringify({ sw: de.scrollWidth, sh: de.scrollHeight, bad });
  });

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

  // One step per screen: Next checks only the step on screen, Back keeps what was typed
  await wait(700);
  check('first step: the dock shows the subtotal and Next, not Pay', (await page.locator('#fc-dock-lbl').innerText()) === 'Subtotal' && (await page.locator('#fc-next').isVisible()) && !(await page.locator('#fc-pay').isVisible()));
  const fit0 = await fits(page);
  check('first step fits the screen', fit0 === true, String(fit0));
  await page.click('#fc-next');
  check('Next moves to Ship to', Boolean(await until(async () => (await stepOf(page)) === 1)) && (await page.locator('#fc-step-title').innerText()) === 'Ship to');
  await page.click('#fc-next');
  await wait(300);
  check('Next on an empty step stays there and says why', (await stepOf(page)) === 1 && (await page.locator('#fc-country-err').innerText()).length > 0);
  await page.click('#fc-prev');
  check('Back returns to the first step with the count kept', Boolean(await until(async () => (await stepOf(page)) === 0)) && (await page.inputValue('#fc-cards')) === '25');
  check('Back puts focus on the step title', await page.evaluate(() => document.activeElement && document.activeElement.id === 'fc-step-title'));
  // Enter in a field is Next on steps 1 to 5: it never runs the Pay check early
  await page.focus('#fc-cards');
  await page.keyboard.press('Enter');
  check('Enter in the card count acts as Next', Boolean(await until(async () => (await stepOf(page)) === 1, 3000)) && (await page.locator('#fc-alert-wrap').isHidden()) && (await page.locator('#fc-invoice').isHidden()));
  check('the new step takes focus', await page.evaluate(() => { const a = document.activeElement; return Boolean(a && (a.id === 'fc-step-title' || (a.closest('.fc-pane') || {}).classList?.contains('fc-cur'))); }));
  check('steps not on screen are inert', await page.evaluate(() => [...document.querySelectorAll('.fc-pane')].every((p) => p.inert === !p.classList.contains('fc-cur'))));
  const tabbed = [];
  for (let i = 0; i < 10; i++) { await page.keyboard.press('Tab'); tabbed.push(await page.evaluate(() => { const p = document.activeElement && document.activeElement.closest('.fc-pane'); return p ? p.classList.contains('fc-cur') : true; })); }
  check('Tab never reaches a step that is not on screen', tabbed.every(Boolean) && (await stepOf(page)) === 1, JSON.stringify(tabbed));
  await page.keyboard.press('Escape');
  await page.click('#fc-prev');
  await until(async () => (await stepOf(page)) === 0, 3000);
  await wait(700);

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
  check('import tax line shows for Jamaica', (await page.locator('#fc-duty').innerText()).includes('Shipping only. Import duties and taxes may be due on delivery.'));
  await page.keyboard.press('Escape');

  // Estimate before the address, then live rates
  const est = await until(async () => { const t = await total(page); return t.startsWith('about') ? t : null; });
  check('estimate before the address', est === 'about $288', est || 'none'); // 25 x $10 + $38 table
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
  await tap(page, '#fc-plus');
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
  await page.evaluate(() => window.scrollTo(0, document.querySelector('#fc-h-del').getBoundingClientRect().top + window.scrollY - 96));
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
  check('organisation name is marked optional', (await page.locator('label[for="fc-org"]').innerText()) === 'Community or organisation name (optional)');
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
  await pay(page);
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
  const estW = await page.locator("#fc-rates .fc-r-days").allInnerTexts();
  check('each estimate is the carrier day count, without "business"', estW.length === 2 && estW.every((t) => /^Estimated delivery: \d+( to \d+)? (days?|weeks)$/.test(t) && !/business/i.test(t)), JSON.stringify(estW));
  const rnames = await page.locator('#fc-rates .fc-r-name').allInnerTexts();
  check('no shipping choice says a word twice in a row', rnames.every((t) => !/\b(\w+) \1\b/.test(t)), JSON.stringify(rnames));
  await page.evaluate(() => window.scrollTo(0, document.querySelector('#fc-h-ship').getBoundingClientRect().top + window.scrollY - 80));
  await shot(page, 'form-390');
  // Walk every step from the first with Next: the dock keeps the total in view and each step fits one screen
  await page.focus('#fc-cards');
  await until(async () => (await stepOf(page)) === 0);
  await wait(700);
  const dockTotal = await total(page);
  for (let s = 0; s < 5; s++) {
    check(`step ${s + 1}: the dock shows the total`, (await page.locator('#fc-sum').isVisible()) && (await total(page)) === dockTotal, await total(page));
    const f = await fits(page);
    check(`step ${s + 1}: fits the screen, nothing off the edge`, f === true, String(f));
    await page.click('#fc-next');
    await until(async () => (await stepOf(page)) === s + 1, 3000);
    await wait(700);
  }
  check('Next walks to the last step, which shows Pay and the same total', (await stepOf(page)) === 5 && (await page.locator('#fc-pay').isVisible()) && (await page.locator('#fc-v-total2').innerText()) === dockTotal);
  const fit5 = await fits(page);
  check('step 6: fits the screen, nothing off the edge', fit5 === true, String(fit5));
  await shot(page, 'summary-390');

  // Order and invoice
  const expected = await total(page);
  await pay(page);
  const inv = await until(async () => (await page.locator('#fc-invoice').isVisible()) ? true : null, 15000);
  check('order makes an invoice', Boolean(inv), REAL_FLASH ? 'Flash TEST' : 'Flash mock');
  check('invoice shows the same total', (await page.locator('#fc-inv-usd').innerText()) === expected, `${expected} vs ${await page.locator('#fc-inv-usd').innerText()}`);
  check('QR code drawn', (await page.locator('#fc-qr svg').count()) === 1);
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
  await page.evaluate(() => { window.fcEmbed.on = false; document.documentElement.classList.remove('fc-embed'); delete window.ReactNativeWebView; });
  await shot(page, 'invoice-390');

  // Simulated payment
  const orders = (await admin('GET', '/orders')).body;
  const orderId = orders[0].id;
  if (REAL_FLASH) await admin('POST', `/orders/${orderId}/simulate-paid`);
  else await j('POST', `http://127.0.0.1:${P.flash}/__mock/pay`, { paymentRequest: pr });
  const paid = await until(async () => (await page.locator('#fc-paid').isVisible()) ? true : null, 12000);
  check('simulated payment moves the page to paid', Boolean(paid));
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
  // If steps.js does not run, the page is one long form: every field and Pay shown, no dead Next
  const lf = await newPage(390);
  await lf.route('**/cards/steps.js*', (r) => r.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await lf.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
  const lfs = await lf.evaluate(() => ({ long: document.body.classList.contains('fc-nosteps'), next: document.getElementById('fc-next').hidden, fields: ['fc-cards', 'fc-country', 'fc-name', 'fc-street1', 'fc-city', 'fc-email'].every((id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth && getComputedStyle(document.getElementById(id).closest('.fc-pane')).opacity === '1'; }), wide: document.documentElement.scrollWidth <= innerWidth }));
  check('without steps.js: one long form, every field shown, no Next', lfs.long && lfs.next && lfs.fields && lfs.wide, JSON.stringify(lfs));
  check('without steps.js: Pay shows at the end of the form', await lf.locator('#fc-pay').isVisible());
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
  await sg.click('#fc-country'); await sg.keyboard.type('United States'); await sg.keyboard.press('Enter');
  await sg.fill('#fc-name', 'Ana Ruiz'); await sg.fill('#fc-street1', '215 Clayton'); await sg.fill('#fc-city', 'San Fransisco');
  await sg.click('#fc-state'); await sg.keyboard.type('CA'); await sg.keyboard.press('Enter');
  await sg.fill('#fc-zip', '94117'); await sg.fill('#fc-org', 'Bay Builders'); await sg.fill('#fc-email', 'ana@example.com');
  await until(async () => (await sg.locator('#fc-rates .fc-rate').count()) >= 1);
  await pay(sg);
  const sgShown = await until(async () => (await sg.locator('#fc-suggest').isVisible()) ? await sg.locator('#fc-sg-theirs').innerText() : null);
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
    await pay(d);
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

  // Address suggestions while typing the street (canned answers: ADDRESS_SUGGEST_URL=mock).
  {
    const sp390 = await newPage(390);
    await sp390.goto(`${WEB}/cards/`, { waitUntil: 'networkidle' });
    await sp390.click('#fc-country'); await sp390.keyboard.type('Jamaica'); await sp390.keyboard.press('Enter');
    await sp390.click('#fc-street1'); await wait(300);
    await sp390.keyboard.type('12 Hop', { delay: 40 });
    const shown = await until(async () => (await sp390.locator('#fc-street1-list [role="option"]').count()) >= 1 && sp390.locator('#fc-asug').isVisible(), 5000);
    const opts = await sp390.locator('#fc-street1-list [role="option"]').allInnerTexts();
    check('suggestions: list under the street field after typing', Boolean(shown) && opts[0] === '12 Hope Road, Kingston, St. Andrew' && opts.length <= 4, opts.join(' | '));
    check('suggestions: OpenStreetMap credit shown', (await sp390.locator('#fc-asug .fc-credit').innerText()).includes('OpenStreetMap contributors'));
    check('suggestions: combobox says it is open', (await sp390.getAttribute('#fc-street1', 'aria-expanded')) === 'true');
    const fitS = await sp390.evaluate(() => ({ w: document.documentElement.scrollWidth <= innerWidth, h: document.documentElement.scrollHeight <= innerHeight, list: document.getElementById('fc-suggest').getBoundingClientRect().bottom <= innerHeight }));
    check('suggestions: open list fits one screen at 390x844', fitS.w && fitS.h && fitS.list, JSON.stringify(fitS));
    if (process.env.SUGGEST_SHOTS) await sp390.screenshot({ path: path.join(process.env.SUGGEST_SHOTS, 's6-suggest-390.png') });
    await sp390.keyboard.press('Escape');
    check('suggestions: Escape closes the list', !(await sp390.locator('#fc-asug').isVisible()) && (await stepOf(sp390)) === 2);
    await sp390.keyboard.type('e', { delay: 40 });
    await until(async () => sp390.locator('#fc-asug').isVisible(), 5000);
    await sp390.keyboard.press('ArrowDown');
    check('suggestions: arrow key marks an option', (await sp390.getAttribute('#fc-street1', 'aria-activedescendant')) === 'fc-sug-0');
    await sp390.keyboard.press('Enter');
    await until(async () => (await stepOf(sp390)) === 3, 3000);
    await wait(800);
    const filled = { street: await sp390.inputValue('#fc-street1'), city: await sp390.inputValue('#fc-city'), state: await sp390.inputValue('#fc-state') };
    check('suggestions: Enter picks, fills street (house number kept), town and parish, and moves to the town step', (await stepOf(sp390)) === 3 && filled.street === '12 Hope Road' && filled.city === 'Kingston' && filled.state === 'St. Andrew', JSON.stringify(filled));
    if (process.env.SUGGEST_SHOTS) await sp390.screenshot({ path: path.join(process.env.SUGGEST_SHOTS, 's6-filled-390.png') });
    // Enter with the list closed is still Next.
    await sp390.click('#fc-street1'); await wait(700);
    await sp390.fill('#fc-street1', '12 Hope Road');
    await wait(100);
    await sp390.keyboard.press('Enter');
    check('suggestions: Enter with the list closed is Next', Boolean(await until(async () => (await stepOf(sp390)) === 3, 3000)));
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
    await ea.context().close();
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
