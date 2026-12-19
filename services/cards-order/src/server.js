// eCash Card order service. Plain node:http, no dependencies.
// Every route lives under /api/cards/ so Caddy can pass the path through unchanged.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createAddressSuggest } from './address-suggest.js';
import { loadConfig, reloadCatalog } from './config.js';
import { publicCatalog } from './designs.js';
import { countryTable, POPULAR } from './countries.js';
import { createFlash } from './flash.js';
import { createMailer } from './mailer.js';
import { createOrders, InputError } from './orders.js';
import { createShippo } from './shippo.js';
import { createStore, orderIdFrom } from './store.js';
import { verifyShippoWebhook } from './webhook.js';

const MAX_BODY = 16 * 1024;

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new InputError('Request too large.', {}, 413)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseJson(raw) {
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new InputError('Body must be JSON.'); }
}

// A small per-IP limiter: `limit` requests per `windowMs`.
function limiter(limit, windowMs) {
  const hits = new Map();
  return (ip) => {
    const now = Date.now();
    const h = hits.get(ip) || { n: 0, start: now };
    if (now - h.start > windowMs) { h.n = 0; h.start = now; }
    h.n += 1;
    hits.set(ip, h);
    if (hits.size > 10_000) hits.clear();
    return h.n <= limit;
  };
}

export function createApp(cfg, deps = {}) {
  const log = deps.log || ((msg, extra) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra })));
  const store = deps.store || createStore(cfg.dataDir);
  const shippo = deps.shippo || createShippo(cfg);
  const flash = deps.flash || createFlash(cfg);
  const mailer = deps.mailer || createMailer(cfg);
  const orders = createOrders({ cfg, store, shippo, flash, mailer, log });
  const suggester = deps.suggest || createAddressSuggest({ cfg, log });
  const quoteLimit = limiter(40, 60_000);
  const orderLimit = limiter(10, 10 * 60_000);
  const statusLimit = limiter(120, 60_000);
  // A fresh invoice for an order whose invoice ran out: about one a minute is all a page needs.
  // Fresh invoices: per address (buyers can share one behind a mobile carrier) and per order.
  const renewLimit = limiter(40, 60_000);
  const renewOrderLimit = limiter(8, 60_000);
  // The address check is a paid Shippo call in live, so it gets its own, tighter limit.
  const checkLimit = limiter(20, 60_000);
  // Wrong admin tokens: 20 per IP per 15 minutes, then every admin call from that IP waits out the window.
  const adminFails = new Map();
  const ADMIN_FAIL_LIMIT = 20;
  const ADMIN_FAIL_WINDOW_MS = 15 * 60_000;

  // Behind one proxy, the last X-Forwarded-For entry is the one that proxy added; earlier ones come from the client.
  const clientIp = (req) => (cfg.trustProxy && String(req.headers['x-forwarded-for'] || '').split(',').at(-1).trim()) || req.socket.remoteAddress || '?';

  // Both sides are hashed first, so the compare takes the same time whatever the length of the guess.
  const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
  const adminDigest = cfg.adminToken ? digest(cfg.adminToken) : null;
  function isAdmin(req) {
    if (!adminDigest) return false;
    const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    return got.length > 0 && crypto.timingSafeEqual(digest(got), adminDigest);
  }
  function adminLocked(ip) {
    const f = adminFails.get(ip);
    if (f && Date.now() - f.start > ADMIN_FAIL_WINDOW_MS) { adminFails.delete(ip); return false; }
    return Boolean(f && f.n >= ADMIN_FAIL_LIMIT);
  }
  function adminFailed(ip) {
    const f = adminFails.get(ip) || { n: 0, start: Date.now() };
    f.n += 1;
    adminFails.set(ip, f);
    if (adminFails.size > 10_000) adminFails.clear();
    if (f.n === ADMIN_FAIL_LIMIT) log('admin locked out', { ip });
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://local');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const m = req.method;
    const ip = clientIp(req);

    if (m === 'GET' && p === '/api/cards/health') return send(res, 200, { ok: true, mode: cfg.mode });

    if (m === 'GET' && p === '/api/cards/config') {
      return send(res, 200, {
        mode: cfg.mode,
        // The designs on sale, each with its own price. cardPriceCents is the default design's, for older pages.
        ...publicCatalog(cfg),
        cardPriceCents: cfg.cardPriceCents,
        priceIsPlaceholder: cfg.cardPriceIsPlaceholder,
        minCards: cfg.minCards,
        maxCards: cfg.maxCards,
        invoiceExpiryMin: cfg.invoiceExpiryMin,
        addressValidation: cfg.addressValidation,
        popular: POPULAR,
        countries: countryTable(),
      });
    }

    if (m === 'POST' && p === '/api/cards/quote') {
      if (!quoteLimit(ip)) return send(res, 429, { error: 'Too many requests. Wait a minute and try again.' });
      return send(res, 200, await orders.quote(parseJson(await readBody(req))));
    }

    if (m === 'POST' && p === '/api/cards/address-check') {
      if (!checkLimit(ip)) return send(res, 429, { error: 'Too many requests. Wait a minute and try again.' });
      return send(res, 200, await orders.checkAddress(parseJson(await readBody(req)), { ip }));
    }

    // Suggestions while typing the street. Never logs the query; any failure is an empty list.
    if (m === 'GET' && p === '/api/cards/address-suggest') {
      const suggestions = await suggester.suggest(url.searchParams.get('country'), url.searchParams.get('q'), ip);
      return send(res, 200, { suggestions });
    }

    if (m === 'POST' && p === '/api/cards/orders') {
      if (!orderLimit(ip)) return send(res, 429, { error: 'Too many orders from here. Wait a few minutes and try again.' });
      const body = parseJson(await readBody(req));
      if (body.website) return send(res, 400, { error: 'Request refused.' }); // honeypot
      const o = await orders.createOrder(body, { ip });
      return send(res, 201, orders.publicView(o));
    }

    let mm;
    if (m === 'GET' && (mm = p.match(/^\/api\/cards\/orders\/([^/]+)$/))) {
      if (!statusLimit(ip)) return send(res, 429, { error: 'Too many requests.' });
      const id = orderIdFrom(mm[1]);
      if (!id) return send(res, 404, { error: 'Order not found.' });
      await orders.refreshPayment(id);
      const o = store.get(id);
      return o ? send(res, 200, orders.publicView(o)) : send(res, 404, { error: 'Order not found.' });
    }

    if (m === 'POST' && (mm = p.match(/^\/api\/cards\/orders\/([^/]+)\/invoice$/))) {
      if (!renewLimit(ip)) return send(res, 429, { error: 'Too many requests.' });
      const id = orderIdFrom(mm[1]);
      if (!id || !store.get(id)) return send(res, 404, { error: 'Order not found.' });
      if (!renewOrderLimit(id)) return send(res, 429, { error: 'Too many requests.' });
      await orders.renewInvoice(id);
      const o = store.get(id);
      return o ? send(res, 200, orders.publicView(o)) : send(res, 404, { error: 'Order not found.' });
    }

    if (m === 'POST' && p === '/api/cards/shippo/webhook') {
      const raw = await readBody(req);
      const check = verifyShippoWebhook(
        { hmacSecret: cfg.shippo.webhookHmacSecret, token: cfg.shippo.webhookToken, toleranceSec: cfg.shippo.webhookToleranceSec },
        { headers: req.headers, rawBody: raw, queryToken: url.searchParams.get('token') },
      );
      if (!check.ok) {
        log('webhook refused', { reason: check.reason, ip });
        return send(res, 401, { error: 'unauthorised' });
      }
      try {
        const out = await orders.onTrackWebhook(parseJson(raw), { trustBody: check.method === 'hmac' });
        return send(res, 200, { ok: true, ...out });
      } catch (e) {
        if (e instanceof InputError) throw e;
        log('webhook handling failed', { error: e.message });
        return send(res, 503, { error: 'try again later' }); // Shippo retries
      }
    }

    if (p.startsWith('/api/cards/admin/')) {
      if (adminLocked(ip)) return send(res, 429, { error: 'Too many wrong tokens. Wait 15 minutes.' });
      if (!isAdmin(req)) { adminFailed(ip); return send(res, 401, { error: 'unauthorised' }); }
      if (m === 'GET' && p === '/api/cards/admin/orders') {
        return send(res, 200, store.list().map(orders.adminRow));
      }
      if ((mm = p.match(/^\/api\/cards\/admin\/orders\/([^/]+)(?:\/([a-z-]+))?$/))) {
        const [, id, action] = mm;
        if (!store.get(id)) return send(res, 404, { error: 'Order not found.' });
        // Every admin answer is the full order as the admin page shows it.
        const done = async (p) => { await p; return send(res, 200, orders.adminView(store.get(id))); };
        if (m === 'GET' && !action) return done();
        if (m === 'POST' && action === 'label') return done(orders.label(id, parseJson(await readBody(req))));
        if (m === 'POST' && action === 'dropped-off') return done(orders.droppedOff(id));
        if (m === 'POST' && action === 'email') return done(orders.resendEmail(id, parseJson(await readBody(req))));
        if (m === 'POST' && action === 'refresh-tracking') return done(orders.refreshTracking(id));
        if (m === 'POST' && action === 'test-track') return done(orders.testTrack(id, parseJson(await readBody(req))));
        if (m === 'POST' && action === 'refresh-payment') return done(orders.refreshPayment(id, { force: true }));
        if (m === 'POST' && action === 'simulate-paid') return done(orders.simulatePaid(id));
      }
    }

    return send(res, 404, { error: 'Not found.' });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (e instanceof InputError) return send(res, e.status, { error: e.message, fields: e.fields });
      log('request failed', { path: req.url.split('?')[0], error: e.message });
      if (!res.headersSent) send(res, 502, { error: 'Something went wrong on our side. Try again in a minute.' });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  const timer = setInterval(() => orders.sweep().catch((e) => log('sweep failed', { error: e.message })), 15_000);
  timer.unref();
  server.on('close', () => clearInterval(timer));

  return { server, orders, store };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const cfg = loadConfig();
  const { server } = createApp(cfg);
  server.listen(cfg.port, cfg.host, () => {
    console.log(JSON.stringify({
      t: new Date().toISOString(), msg: 'cards-order listening', host: cfg.host, port: cfg.port, mode: cfg.mode,
      shippo: cfg.shippo.apiKey ? cfg.shippo.apiUrl : 'not configured',
      flash: cfg.flash.walletId || cfg.flash.payeeUsername ? `${cfg.flash.apiUrl} (${cfg.flash.apiKey ? 'api key' : 'on behalf of ' + (cfg.flash.payeeUsername ? 'user ' + cfg.flash.payeeUsername : 'wallet')})` : 'not configured',
      mail: cfg.mail.transport, pricePlaceholder: cfg.cardPriceIsPlaceholder, paidAlerts: cfg.alert.state,
      designs: cfg.catalog.designs.map((d) => `${d.id} ${d.priceCents}${d.available ? '' : ' (off)'}`), defaultDesign: cfg.catalog.defaultDesign,
    }));
  });
  // SIGHUP reads designs.json again, so a design or a price changes without a restart and without losing
  // the quotes buyers hold. A bad file is reported and the catalog stays as it was.
  process.on('SIGHUP', () => {
    const line = (msg, extra) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));
    try {
      const c = reloadCatalog(cfg);
      line('designs reloaded', { designs: c.designs.map((d) => `${d.id} ${d.priceCents}${d.available ? '' : ' (off)'}`), defaultDesign: c.defaultDesign });
    } catch (e) {
      line('designs NOT reloaded, the earlier ones stay', { error: e.message });
    }
  });
}
