// The order flow: quote, order with a Lightning invoice, payment, label, tracking, email.
import crypto from 'node:crypto';
import { addressRules, countryName, isAllowedCountry, regionValue } from './countries.js';
import { bufferedShippingCents, centsToSats, fallbackRate, formatUsd, totals } from './pricing.js';
import { newOrderId } from './store.js';
import { V2_COUNTRIES } from './shippo.js';
import { fold } from './countries.js';
import { buildSteps, slimEvent } from './tracking.js';
import { BUILDERS, BUYER_EMAILS } from './emails.js';
import { createAddressLimits } from './address-limits.js';
import { createAlerter } from './alert.js';
import { orderDesign, readDesign } from './designs.js';

export class InputError extends Error {
  constructor(message, fields = {}, status = 400) {
    super(message);
    this.fields = fields;
    this.status = status;
  }
}

// One plain address: no spaces, quotes, brackets, commas or semicolons, so it can only ever name one mailbox.
const EMAIL_RE = /^[^\s@"<>()[\]\\,;:]+@[^\s@"<>()[\]\\,;:]+\.[^\s@"<>()[\]\\,;:]{2,}$/;
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// Address check. With partial=true, missing fields are fine (used for early estimates).
export function readAddress(input, { partial = false } = {}) {
  const a = input || {};
  const country = clean(a.country, 2).toUpperCase();
  const fields = {};
  if (!isAllowedCountry(country)) fields.country = 'Choose a country from the list.';
  const rules = isAllowedCountry(country) ? addressRules(country) : null;
  const out = {
    name: clean(a.name, 80), street1: clean(a.street1, 100), street2: clean(a.street2, 100),
    city: clean(a.city, 60), state: clean(a.state, 60), zip: clean(a.zip, 20).toUpperCase(), country,
  };
  if (rules) {
    if (rules.city === 'hidden') out.city = '';
    if (rules.region === 'hidden') out.state = '';
    if (rules.postcode === 'hidden') out.zip = '';
    if (rules.regions && out.state) {
      const v = regionValue(country, out.state);
      if (v) out.state = v;
      else fields.state = `Choose a ${rules.regionLabel.toLowerCase()} from the list.`;
    }
  }
  if (!partial) {
    if (!out.name) fields.name = 'Enter the name of the person who receives the parcel.';
    if (!out.street1) fields.street1 = 'Enter the street address.';
    if (rules?.city === 'required' && !out.city) fields.city = `Enter the ${rules.cityLabel.toLowerCase()}.`;
    if (rules?.region === 'required' && !out.state) fields.state = `Enter the ${rules.regionLabel.toLowerCase()}.`;
    if (rules?.postcode === 'required' && !out.zip) fields.zip = `Enter the ${rules.postcodeLabel.toLowerCase()}.`;
  }
  if (rules?.postcodePattern && out.zip && !new RegExp(rules.postcodePattern, 'i').test(out.zip)) {
    fields.zip = `Check the ${rules.postcodeLabel.toLowerCase()}.`;
  }
  return { address: out, fields, complete: Object.keys(fields).length === 0 };
}

export function readCards(v, cfg) {
  const n = typeof v === 'number' ? v : /^\d+$/.test(String(v ?? '').trim()) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < cfg.minCards) return { error: `Enter a whole number of cards, ${cfg.minCards} or more.` };
  if (n > cfg.maxCards) return { error: `For more than ${cfg.maxCards} cards, email card@getflash.io and we quote by hand.` };
  return { cards: n };
}

function quoteKey(cards, address) {
  return crypto.createHash('sha256').update(JSON.stringify([cards, address])).digest('hex');
}

// Of the live rates, offer the cheapest and the fastest (one rate when they are the same).
export function pickRates(rates) {
  if (!rates.length) return [];
  const cheapest = rates.reduce((a, b) => (b.carrierCents < a.carrierCents ? b : a));
  const timed = rates.filter((r) => r.estimatedDays);
  const fastest = timed.length
    ? timed.reduce((a, b) => (b.estimatedDays < a.estimatedDays || (b.estimatedDays === a.estimatedDays && b.carrierCents < a.carrierCents) ? b : a))
    : cheapest;
  return fastest.id === cheapest.id ? [cheapest] : [cheapest, fastest];
}

export function createOrders({ cfg, store, shippo, flash, mailer, log = () => {}, deps = {} }) {
  const quotes = new Map();
  const alerter = deps.alerter || createAlerter({ cfg, log, fetch: deps.fetch });

  function saveQuote(q) {
    quotes.set(q.id, q);
    if (quotes.size > 5000) quotes.delete(quotes.keys().next().value);
  }

  async function priced(rates, cards, cardPriceCents) {
    const satPrice = await flash.satPrice();
    return rates.map((r) => {
      const t = totals(cards, cardPriceCents, r.shippingCents);
      return { id: r.id, source: r.source, carrier: r.carrier, service: r.service, days: r.days, shippingCents: r.shippingCents, totalCents: t.totalCents, totalSats: centsToSats(t.totalCents, satPrice) };
    });
  }

  async function quote(body) {
    const c = readCards(body?.cards, cfg);
    if (c.error) throw new InputError(c.error, { cards: c.error });
    const { address, fields, complete } = readAddress(body?.address, { partial: !body?.final });
    if (fields.country) throw new InputError(fields.country, fields);
    const full = readAddress(body?.address).complete;
    const cards = c.cards;
    // The design and its price come from the catalog. The price is fixed here for this quote.
    const d = readDesign(body?.design, cfg);
    if (d.error) throw new InputError(d.error, { design: d.error });
    const design = { id: d.design.id, name: d.design.name, priceCents: d.design.priceCents };
    const base = { cards, design: { id: design.id, name: design.name }, cardPriceCents: design.priceCents, cardsCents: cards * design.priceCents, country: address.country, international: address.country !== 'US' };

    if (!full) {
      // Early estimate from the fixed table, before the address is filled in.
      const fb = fallbackRate(address.country, cards);
      return { ...base, complete: false, source: fb ? 'table' : 'none', rates: fb ? await priced([fb], cards, design.priceCents) : [], fields: complete ? {} : fields };
    }

    let rates = [];
    let source = 'live';
    let notice = '';
    try {
      const live = await shippo.rates({ to: { ...address, email: '' }, cards });
      rates = pickRates(live.rates).map((r) => ({ ...r, shippingCents: bufferedShippingCents(r.carrierCents, cfg.shippingBufferPct) }));
      if (!rates.length) log('shippo returned no USD rates', { country: address.country, messages: live.messages });
    } catch (e) {
      log('shippo rates failed', { error: e.message });
    }
    if (!rates.length) {
      const fb = fallbackRate(address.country, cards);
      source = fb ? 'table' : 'none';
      rates = fb ? [fb] : [];
      notice = fb ? 'Live rates are unavailable, so this is our standard price for your country.' : 'We cannot price shipping to this country right now. Email card@getflash.io and we quote by hand.';
    }
    const q = { id: crypto.randomUUID(), key: quoteKey(cards, address), cards, address, design, rates, source, createdAt: Date.now() };
    if (rates.length) saveQuote(q);
    return { ...base, complete: true, quoteId: rates.length ? q.id : null, expiresInSec: cfg.quoteTtlSec, source, notice, rates: await priced(rates, cards, design.priceCents) };
  }

  // Shippo's address check, asked when the buyer presses Pay. It never blocks: a country Shippo does not
  // cover, a failed call, a low-confidence answer or a reached cap all come back as 'skipped' or 'valid'.
  // 'suggest' carries a corrected address; 'invalid' carries Shippo's reasons.
  // It is a paid call in live, so: only for a live quote of this very address (the page asks after the
  // quote, at Pay), at most one call per normalised address per quote, answers cached an hour by that
  // normalised address, and the per-IP-hour and daily caps in address-limits.js.
  const checks = new Map();
  let limits = deps.addressLimits || null; // made on first use, so the day's count is read only when checks run
  const addressLimits = () => (limits ||= createAddressLimits({ dataDir: cfg.dataDir, perIpHour: cfg.addressCheckPerIpHour ?? 10, dailyCap: cfg.addressCheckDailyCap ?? 100, log }));
  // What Shippo is asked about, folded (case, accents, spacing, punctuation). The name is not part of it.
  const checkKey = (a) => crypto.createHash('sha256').update(JSON.stringify(['country', 'street1', 'street2', 'city', 'state', 'zip'].map((f) => fold(a[f])))).digest('hex');
  async function checkAddress(body, meta = {}) {
    const { address, fields } = readAddress(body?.address);
    if (Object.keys(fields).length) throw new InputError('Some fields need a fix.', fields);
    if (!cfg.addressValidation || !shippo.configured) return { status: 'skipped', reason: 'off' };
    if (!V2_COUNTRIES.has(address.country)) return { status: 'skipped', reason: 'country' };
    const q = quotes.get(String(body?.quoteId || ''));
    if (!q || Date.now() - q.createdAt > cfg.quoteTtlSec * 1000 || q.key !== quoteKey(q.cards, address)) return { status: 'skipped', reason: 'quote' };
    const key = checkKey(address);
    q.checked = q.checked || new Map();
    if (q.checked.has(key)) return q.checked.get(key);
    const hit = checks.get(key);
    if (hit && Date.now() - hit.at < 3600_000) { q.checked.set(key, hit.answer); return hit.answer; }
    const allowed = addressLimits().take(meta.ip || '?');
    if (!allowed.ok) return { status: 'skipped', reason: 'limit' };
    let answer;
    try {
      const r = await shippo.validateAddress(address);
      const value = r.analysis?.validation_result?.value;
      const reasons = (r.analysis?.validation_result?.reasons || []).map((x) => x.description).filter(Boolean).slice(0, 3);
      const rec = r.recommended_address;
      const sure = ['high', 'medium'].includes(rec?.confidence_result?.score);
      let suggestion = null;
      if (rec && sure) {
        const s = readAddress({ ...address, street1: rec.address_line_1 || address.street1, street2: rec.address_line_2 ?? address.street2,
          city: rec.city_locality || address.city, state: rec.state_province || address.state, zip: rec.postal_code || address.zip }, { partial: true });
        const same = ['street1', 'street2', 'city', 'state', 'zip'].every((f) => fold(s.address[f]) === fold(address[f]));
        if (!Object.keys(s.fields).length && !same) suggestion = s.address;
      }
      if (value === 'invalid') answer = { status: 'invalid', reasons };
      else if (suggestion) answer = { status: 'suggest', suggestion, reasons };
      else answer = { status: 'valid' };
      log('address checked', { country: address.country, result: value || 'none', answer: answer.status, today: allowed.today });
    } catch (e) {
      log('address check failed', { country: address.country, error: e.message, today: allowed.today });
      answer = { status: 'skipped', reason: 'error' };
      q.checked.set(key, answer); // one call per address per quote, even when it failed
      return answer;
    }
    q.checked.set(key, answer);
    checks.set(key, { at: Date.now(), answer });
    if (checks.size > 2000) checks.delete(checks.keys().next().value);
    return answer;
  }

  async function createOrder(body, meta = {}) {
    const fields = {};
    const org = clean(body?.organisation, 120); // optional; when given, the same 120-character and control-character limits
    const email = clean(body?.email, 160);
    if (!EMAIL_RE.test(email)) fields.email = 'Enter an email like name@example.com.';
    const c = readCards(body?.cards, cfg);
    if (c.error) fields.cards = c.error;
    const { address, fields: af } = readAddress(body?.address);
    Object.assign(fields, af);
    const d = readDesign(body?.design, cfg);
    if (d.error) fields.design = d.error;
    if (Object.keys(fields).length) throw new InputError('Some fields need a fix.', fields);

    const q = quotes.get(String(body?.quoteId || ''));
    if (!q || Date.now() - q.createdAt > cfg.quoteTtlSec * 1000 || q.key !== quoteKey(c.cards, address)) {
      throw new InputError('Your shipping price is out of date. We have fetched a new one.', {}, 409);
    }
    // The order is for the design the quote priced, at the price the buyer was shown. A different design,
    // or a catalog price that changed since the quote, sends the page back for a new quote.
    const design = { id: d.design.id, name: d.design.name, priceCents: d.design.priceCents };
    if (!q.design || q.design.id !== design.id) throw new InputError('Your price is for another card design. We have fetched a new one.', {}, 409);
    if (q.design.priceCents !== design.priceCents) {
      quotes.delete(q.id);
      throw new InputError('The price of this card has changed. We have fetched a new one.', {}, 409);
    }
    const rate = q.rates.find((r) => r.id === body?.rateId);
    if (!rate) throw new InputError('Choose a delivery option.', { rate: 'Choose a delivery option.' });

    const t = totals(c.cards, design.priceCents, rate.shippingCents);
    const id = newOrderId();
    const invoice = await flash.createInvoice({
      amountCents: t.totalCents,
      memo: `eCash Card order ${id}: ${c.cards} cards`,
      expiresInMin: cfg.invoiceExpiryMin,
    });
    const now = new Date();
    const payUntil = new Date(now.getTime() + cfg.invoiceExpiryMin * 60_000);
    const order = {
      id, mode: cfg.mode, status: 'awaiting_payment', createdAt: now.toISOString(),
      buyer: { organisation: org, email }, address, cards: c.cards, design, totals: t,
      rate: { id: rate.id, source: rate.source, carrier: rate.carrier, service: rate.service, serviceToken: rate.serviceToken || '', days: rate.days, carrierCents: rate.carrierCents ?? null, shippingCents: rate.shippingCents },
      // payUntil is how long this order can be paid at this price. One invoice may live far less (Flash's
      // USD invoices last 60 seconds), so the buyer's page asks for a fresh one until payUntil (renewInvoice).
      payUntil: payUntil.toISOString(),
      invoice: invoiceRecord(invoice, now, payUntil),
      pastInvoices: [],
      paidAt: null, shipment: null, tracking: { events: [] }, emails: [], notes: [], ip: meta.ip || null,
    };
    quotes.delete(q.id);
    store.put(order);
    log('order created', { id, cards: c.cards, totalCents: t.totalCents, country: address.country });
    return order;
  }

  // What we keep of an invoice. expiresAt is the invoice's own expiry when Flash's answer carries one we can
  // read, and never later than the order's payUntil; without one it is payUntil, as before.
  function invoiceRecord(invoice, now, payUntil) {
    const real = invoice.expiresAt instanceof Date ? invoice.expiresAt.getTime() : NaN;
    const at = Number.isFinite(real) && real > now.getTime() ? Math.min(real, payUntil.getTime()) : payUntil.getTime();
    return {
      paymentRequest: invoice.paymentRequest, paymentHash: invoice.paymentHash, satoshis: invoice.satoshis ?? null,
      issuedAt: now.toISOString(), expiresAt: new Date(at).toISOString(),
    };
  }

  function orderEmail(o) {
    const a = o.address;
    // The invoice that was paid: the current one, or one it replaced.
    const paid = [o.invoice, ...(o.pastInvoices || [])].find((p) => p.paymentRequest === o.paidInvoice) || o.invoice;
    const link = `${cfg.publicBaseUrl}/cards/order/?id=${o.id}`;
    return {
      to: cfg.mail.to,
      subject: `${cfg.mode === 'test' ? '[TEST] ' : ''}eCash Card order ${o.id}: ${o.cards} cards to ${countryName(a.country)}`,
      text: [
        `Paid ${o.paidAt}. Pack and ship this order.`, '',
        `Order: ${o.id}`, `Mode: ${o.mode}`,
        o.buyer.organisation ? `Organisation: ${o.buyer.organisation}` : undefined, `Email: ${o.buyer.email}`, `Cards: ${o.cards}`, '',
        'Ship to:', a.name, a.street1, a.street2, [a.city, a.state, a.zip].filter(Boolean).join(', '), countryName(a.country), '',
        `Delivery paid for: ${o.rate.service} (${o.rate.days || 'no estimate'}), ${o.rate.source === 'live' ? 'live rate' : 'fixed table rate'}`,
        `Design: ${orderDesign(o, cfg).name}`,
        `Cards: ${formatUsd(o.totals.cardsCents)} (${o.cards} x ${formatUsd(o.totals.cardPriceCents)})`,
        `Shipping: ${formatUsd(o.totals.shippingCents)}`,
        `Total: ${formatUsd(o.totals.totalCents)}${paid.satoshis ? ` (${paid.satoshis} sats)` : ''}`,
        `Payment hash: ${paid.paymentHash}`, '',
        `Pack, buy the label and mark it dropped off on the admin page: ${cfg.publicBaseUrl}/cards/admin/#/o/${o.id}`, '',
        `Buyer's order page: ${link}`,
      ].filter((l) => l !== undefined).join('\n').replace(/\n{3,}/g, '\n\n'),
    };
  }

  async function markPaid(o, how, paidInvoice = o.invoice.paymentRequest) {
    if (o.paidAt) return;
    o.paidAt = new Date().toISOString();
    o.paidInvoice = paidInvoice;
    o.status = 'paid';
    o.notes.push(`${o.paidAt} paid (${how})`);
    try {
      const sent = await mailer.send(orderEmail(o));
      o.emails.push({ at: new Date().toISOString(), to: cfg.mail.to, via: mailer.name, id: sent?.id || null });
    } catch (e) {
      o.notes.push(`${new Date().toISOString()} order email failed: ${e.message}`);
      log('order email failed', { id: o.id, error: e.message });
    }
    // The owner's phone alert, from this same single point, so once per order (late and simulated payments
    // too). Not awaited: it cannot hold up or change the paid handling, and its failures are swallowed.
    alerter.orderPaid(o);
    await emailBuyer(o, 'paid');
    log('order paid', { id: o.id, how });
  }

  // One email per kind per order (paid, shipped, delivered). A failure is kept on the order for the admin
  // page, which can send it again. Logs carry the order id and kind, never the address.
  async function emailBuyer(o, kind, { again = false } = {}) {
    o.buyerEmails = o.buyerEmails || {};
    if (o.buyerEmails[kind]?.sentAt && !again) return;
    const at = new Date().toISOString();
    try {
      const sent = await mailer.send(BUILDERS[kind](o, cfg));
      o.buyerEmails[kind] = { sentAt: at, via: mailer.name, id: sent?.id || null };
      o.emails.push({ at, kind, to: 'buyer', via: mailer.name, id: sent?.id || null });
      log('buyer email sent', { id: o.id, kind });
    } catch (e) {
      o.buyerEmails[kind] = { ...(o.buyerEmails[kind] || {}), failedAt: at, error: e.message.slice(0, 200) };
      o.notes.push(`${at} ${kind} email to the buyer failed: ${e.message}`);
      log('buyer email failed', { id: o.id, kind, error: e.message });
    }
  }

  // Status follows the furthest step done, or 'problem' while the carrier reports one.
  function restatus(o) {
    const s = buildSteps(o);
    o.status = s.problem ? 'problem' : (s.steps.filter((x) => x.done).at(-1)?.key || o.status);
    return s;
  }

  // The shipped email goes once the parcel is dropped off (marked by hand or scanned by the carrier);
  // the delivered email once the carrier says delivered.
  async function emailForSteps(o, s) {
    const done = (k) => s.steps.find((x) => x.key === k)?.done;
    if (done('dropped_off')) await emailBuyer(o, 'shipped');
    if (done('delivered')) await emailBuyer(o, 'delivered');
  }

  // Ask Flash about an unpaid order, at most every 2 seconds per order.
  // Our own clock can expire an order whose invoice Flash still calls PENDING (Flash may keep an invoice
  // open longer than we asked). Such an order is shown as expired but is still checked, every
  // LATE_CHECK_MS, for LATE_WINDOW_MS, so a late payment is recorded instead of lost.
  const LATE_CHECK_MS = 60_000;
  const LATE_WINDOW_MS = 24 * 60 * 60_000;
  function lateCheckDue(o) {
    return o.status === 'expired' && !o.paidAt && o.invoice.expiredBy === 'clock'
      && Date.now() - Date.parse(o.invoice.expiresAt) < LATE_WINDOW_MS;
  }
  // An order can hold more than one invoice: the current one and those it replaced (renewInvoice). A new one
  // is issued only after Flash calls the current one EXPIRED, but a payment already in flight can still
  // settle just after that. So for OTHER_CHECK_WINDOW_MS after an invoice's expiry it is still asked about,
  // at most every OTHER_CHECK_MS:
  // - paid while the order is unpaid: the order is paid (by that invoice);
  // - paid when the order is already paid by another invoice: a second payment. It is written on the order,
  //   logged and mailed to the owner once, so it can be refunded. It is never silent.
  // The same goes for the order's last invoice once Flash has called it EXPIRED and nothing replaced it
  // (the buyer left, or the time to pay ran out): it is asked about for the same window.
  // Asked every OTHER_CHECK_MS for the first two minutes after the expiry, when a payment in flight would
  // settle, then once a minute. The calls for one order go out together, so the order's lock is held for
  // about one Flash call however many invoices it has.
  const OTHER_CHECK_MS = 20_000;
  const OTHER_CHECK_SLOW_MS = 60_000;
  const OTHER_CHECK_FAST_FOR_MS = 2 * 60_000;
  const OTHER_CHECK_WINDOW_MS = 10 * 60_000;
  function otherInvoicesDue(o, now = Date.now()) {
    const all = [...(o.pastInvoices || [])];
    if (o.paidAt && o.paidInvoice && o.invoice.paymentRequest !== o.paidInvoice) all.push(o.invoice);
    if (!o.paidAt && o.status === 'expired' && o.invoice.expiredBy === 'flash') all.push(o.invoice);
    return all.filter((p) => {
      if (p.paymentRequest === o.paidInvoice || p.paidSeenAt) return false;
      const age = now - Date.parse(p.expiresAt);
      if (age >= OTHER_CHECK_WINDOW_MS) return false;
      const every = age < OTHER_CHECK_FAST_FOR_MS ? OTHER_CHECK_MS : OTHER_CHECK_SLOW_MS;
      return now - (p.checkedAt ? Date.parse(p.checkedAt) : 0) >= every;
    });
  }
  async function checkOtherInvoices(o) {
    const due = otherInvoicesDue(o);
    const answers = await Promise.all(due.map(async (p) => {
      p.checkedAt = new Date().toISOString();
      try {
        return await flash.paymentStatus(p.paymentRequest);
      } catch (e) {
        log('flash status failed', { id: o.id, error: e.message });
        return null;
      }
    }));
    for (const [i, p] of due.entries()) {
      if (answers[i] !== 'PAID') continue;
      p.paidSeenAt = new Date().toISOString();
      if (!o.paidAt) {
        await markPaid(o, 'flash, an earlier invoice of this order', p.paymentRequest);
        log('payment on an earlier invoice recorded', { id: o.id });
      } else {
        o.notes.push(`${p.paidSeenAt} SECOND PAYMENT on this order (payment hash ${p.paymentHash}). Refund it.`);
        log('second payment on one order', { id: o.id, paymentHash: p.paymentHash });
        try {
          await mailer.send({
            to: cfg.mail.to,
            subject: `${cfg.mode === 'test' ? '[TEST] ' : ''}eCash Card order ${o.id} was paid twice: refund one payment`,
            text: [`Order ${o.id} was already paid when a second invoice of the same order was also paid.`, '',
              `Amount: ${formatUsd(o.totals.totalCents)}`, `Second payment hash: ${p.paymentHash}`, `Buyer email: ${o.buyer.email}`, '',
              `Order: ${cfg.publicBaseUrl}/cards/admin/#/o/${o.id}`].join('\n'),
          });
        } catch (e) {
          o.notes.push(`${new Date().toISOString()} second-payment email failed: ${e.message}`);
        }
      }
    }
  }
  function otherCheckDue(o) { return o.mode === cfg.mode && otherInvoicesDue(o).length > 0; }

  async function refreshPayment(id, { force = false } = {}) {
    return store.update(id, async (o) => {
      if (o.mode !== cfg.mode) return false;
      const late = lateCheckDue(o);
      if (o.status !== 'awaiting_payment' && !late) {
        if (!otherInvoicesDue(o).length) return false;
        await checkOtherInvoices(o);
        return;
      }
      // Save when an earlier invoice was asked about, even if the current one is not due yet.
      const askedOthers = otherInvoicesDue(o).length > 0;
      await checkOtherInvoices(o);
      if (o.paidAt) return;
      const last = o.invoice.checkedAt ? Date.parse(o.invoice.checkedAt) : 0;
      if (!force && Date.now() - last < (late ? LATE_CHECK_MS : 2000)) return askedOthers ? undefined : false;
      o.invoice.checkedAt = new Date().toISOString();
      let status;
      try {
        status = await flash.paymentStatus(o.invoice.paymentRequest);
      } catch (e) {
        log('flash status failed', { id, error: e.message });
        return;
      }
      if (status === 'PAID') {
        await markPaid(o, late ? 'flash, after our expiry' : 'flash');
        if (late) log('late payment recorded', { id });
      } else if (status === 'EXPIRED') {
        o.status = 'expired';
        o.invoice.expiredBy = 'flash';
      } else if (!late && Date.now() > Date.parse(o.payUntil || o.invoice.expiresAt) + 5 * 60_000) {
        o.status = 'expired';
        o.invoice.expiredBy = 'clock';
      }
    });
  }

  // A fresh invoice for the same order, same total, while the order can still be paid (payUntil). Asked for
  // by the buyer's page when the invoice on screen has run out. Under the order's lock, so two tabs or a
  // reload get the same answer. Nothing new is issued unless Flash itself calls the current invoice EXPIRED:
  // - PAID: the order is marked paid;
  // - PENDING (or Flash cannot be reached): the current invoice stays, so there are never two open at once;
  // - EXPIRED: the replaced invoice is kept in pastInvoices and still asked about for a while (above).
  // The count is capped, so an order cannot be used to mint invoices without end.
  const maxRenewals = Math.ceil((cfg.invoiceExpiryMin * 60) / 45) + 2;
  function renewable(o, now = Date.now()) {
    return !o.paidAt && o.mode === cfg.mode && (o.status === 'awaiting_payment' || o.status === 'expired')
      && Boolean(o.payUntil) && now < Date.parse(o.payUntil) && (o.pastInvoices || []).length < maxRenewals;
  }
  async function renewInvoice(id) {
    return store.update(id, async (o) => {
      if (!renewable(o)) return false;
      let status;
      try {
        status = await flash.paymentStatus(o.invoice.paymentRequest);
      } catch (e) {
        log('flash status failed', { id, error: e.message });
        return false;
      }
      o.invoice.checkedAt = new Date().toISOString();
      if (status === 'PAID') { await markPaid(o, 'flash'); return; }
      await checkOtherInvoices(o);
      if (o.paidAt || status !== 'EXPIRED') return;
      const now = new Date();
      const payUntil = new Date(o.payUntil);
      const invoice = await flash.createInvoice({
        amountCents: o.totals.totalCents,
        memo: `eCash Card order ${o.id}: ${o.cards} cards`,
        expiresInMin: Math.max(1, Math.ceil((payUntil.getTime() - now.getTime()) / 60_000)),
      });
      o.pastInvoices = [...(o.pastInvoices || []), { ...o.invoice, replacedAt: now.toISOString() }];
      o.invoice = invoiceRecord(invoice, now, payUntil);
      o.status = 'awaiting_payment';
      log('invoice renewed', { id, n: o.pastInvoices.length });
    });
  }

  async function simulatePaid(id) {
    if (cfg.mode !== 'test') throw new InputError('Only in test mode.', {}, 403);
    return store.update(id, async (o) => {
      if (o.mode !== 'test') throw new InputError('Only test orders.', {}, 403);
      if (o.status !== 'awaiting_payment') throw new InputError(`Order is ${o.status}.`, {}, 409);
      await markPaid(o, 'simulated in test mode');
    });
  }

  async function applyTrack(o, track) {
    const history = [...(track.tracking_history || [])];
    if (track.tracking_status) history.push(track.tracking_status);
    const seen = new Set();
    o.tracking.events = history.map(slimEvent).filter((e) => {
      const k = `${e.status}|${e.substatus}|${e.date}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    o.tracking.current = track.tracking_status ? slimEvent(track.tracking_status) : null;
    o.tracking.eta = track.eta || null;
    o.tracking.updatedAt = new Date().toISOString();
    await emailForSteps(o, restatus(o));
  }

  // An order made in the other mode (test orders kept on a server switched to live) is shown but never
  // acted on: no emails to its buyer, no calls to the other mode's Flash or Shippo.
  function sameMode(o) {
    if (o.mode !== cfg.mode) throw new InputError(`This is a ${o.mode} order and the service runs in ${cfg.mode} mode.`, {}, 409);
  }

  // A Shippo call with no answer (timeout, network) or a 5xx may hide a label that was bought anyway.
  const ambiguous = (e) => !(e instanceof InputError) && (!e.status || e.status >= 500);

  async function buyLabelByApi(o, body) {
    if (!shippo.configured) throw new InputError('Shippo is not configured.', {}, 409);
    if (o.labelAttempt?.ambiguous && body?.force !== true) {
      throw new InputError(`A label purchase at ${o.labelAttempt.at} ended without a clear answer (${o.labelAttempt.error}). Check the Shippo dashboard for a label on this order; if there is none, send "force": true.`, { needsForce: true }, 409);
    }
    const fresh = await shippo.rates({ to: { ...o.address, email: o.buyer.email }, cards: o.cards });
    if (!fresh.rates.length) throw new InputError('Shippo returned no rates for this address.', {}, 502);
    // The service the buyer paid for, or one the admin names. Never a silent swap to another service.
    const named = clean(body?.serviceToken, 80);
    const want = named || o.rate.serviceToken;
    const rate = (want && fresh.rates.find((r) => r.serviceToken === want))
      || (!named && fresh.rates.find((r) => r.service === o.rate.service));
    if (!rate) {
      const offered = fresh.rates.map((r) => `${r.serviceToken} (${r.service}, ${formatUsd(r.carrierCents)})`).join('; ');
      throw new InputError(`The paid service (${o.rate.service}) is not offered now. Choose one with "serviceToken": ${offered}`,
        { offered: fresh.rates.map((r) => ({ serviceToken: r.serviceToken, service: r.service, carrierCents: r.carrierCents, days: r.days || '' })) }, 409);
    }
    let label;
    try {
      label = await shippo.buyLabel(rate.id, `order ${o.id}`);
    } catch (e) {
      // Saved even though the request fails, so a retry sees it.
      o.labelAttempt = { at: new Date().toISOString(), rateId: rate.id, error: e.message, ambiguous: ambiguous(e) };
      store.put(o);
      throw e;
    }
    o.labelAttempt = null;
    o.shipment = { mode: 'api', carrier: rate.carrier, service: rate.service, trackingNumber: label.trackingNumber, labelUrl: label.labelUrl, transactionId: label.transactionId, carrierCents: rate.carrierCents, labelAt: new Date().toISOString() };
    if (rate.carrierCents > o.totals.shippingCents) o.notes.push(`${o.shipment.labelAt} label cost ${formatUsd(rate.carrierCents)} is above the ${formatUsd(o.totals.shippingCents)} the buyer paid`);
  }

  async function label(id, body) {
    return store.update(id, async (o) => {
      sameMode(o);
      if (!o.paidAt) throw new InputError('The order is not paid.', {}, 409);
      if (o.shipment) throw new InputError('This order already has a label.', {}, 409);
      if (body?.mode === 'api') {
        await buyLabelByApi(o, body);
      } else if (body?.mode === 'manual') {
        const carrier = clean(body.carrier, 40).toLowerCase();
        const trackingNumber = clean(body.trackingNumber, 60).replace(/\s/g, '');
        if (!/^[a-z0-9_]{2,40}$/.test(carrier) || !/^[A-Za-z0-9_-]{6,60}$/.test(trackingNumber)) {
          throw new InputError('Give carrier (as Shippo names it, e.g. usps, dhl_express) and trackingNumber.');
        }
        const other = store.findByTracking(trackingNumber);
        if (other && other.id !== o.id) throw new InputError(`Order ${other.id} already has tracking number ${trackingNumber}.`, {}, 409);
        o.shipment = { mode: 'manual', carrier, service: clean(body.service, 80) || o.rate.service, trackingNumber, labelUrl: null, labelAt: new Date().toISOString() };
        if (shippo.configured) {
          try {
            const track = await shippo.registerTrack(carrier, trackingNumber, `order ${o.id}`);
            if (track?.tracking_status || track?.tracking_history?.length) await applyTrack(o, track);
          } catch (e) {
            o.notes.push(`${new Date().toISOString()} could not register tracking with Shippo: ${e.message}`);
          }
        }
      } else {
        throw new InputError('mode must be api or manual');
      }
      if (o.status === 'paid') o.status = 'label';
      log('label created', { id: o.id, mode: o.shipment.mode });
    });
  }

  // Test mode only: follow one of Shippo's test tracking numbers (SHIPPO_PRE_TRANSIT, SHIPPO_TRANSIT,
  // SHIPPO_DELIVERED, SHIPPO_RETURNED, SHIPPO_FAILURE) from the real Shippo API, so the order page can be
  // walked through its steps. Shippo dates those canned events a few days back, so their times are spread,
  // in order, between one minute after the label and now. The real label stays on the order.
  const TEST_NUMBERS = ['SHIPPO_PRE_TRANSIT', 'SHIPPO_TRANSIT', 'SHIPPO_DELIVERED', 'SHIPPO_RETURNED', 'SHIPPO_FAILURE'];
  async function testTrack(id, body) {
    if (cfg.mode !== 'test') throw new InputError('Only in test mode.', {}, 403);
    const number = String(body?.number || '').toUpperCase();
    if (!TEST_NUMBERS.includes(number)) throw new InputError(`number must be one of ${TEST_NUMBERS.join(', ')}`);
    return store.update(id, async (o) => {
      if (o.mode !== 'test') throw new InputError('Only test orders.', {}, 403);
      if (!o.shipment) throw new InputError('Make the label first.', {}, 409);
      const track = await shippo.getTrack('shippo', number);
      const when = (e) => Date.parse(e.status_date || e.object_created);
      const times = [...(track.tracking_history || []), track.tracking_status].filter(Boolean).map(when).filter(Number.isFinite);
      const first = Math.min(...times);
      const last = Math.max(...times);
      const t0 = Date.parse(o.shipment.labelAt) + 60_000;
      const t1 = Math.max(Date.now(), t0);
      const place = (t) => (last === first ? t1 : t0 + ((t - first) / (last - first)) * (t1 - t0));
      const move = (e) => (e ? { ...e, status_date: new Date(place(when(e))).toISOString() } : e);
      o.shipment.testTracking = number;
      await applyTrack(o, { ...track, tracking_history: (track.tracking_history || []).map(move), tracking_status: move(track.tracking_status), eta: null });
    });
  }

  // The owner handed the parcel to the carrier. Marks the step and sends the buyer the shipped email,
  // without waiting for the carrier's first scan.
  async function droppedOff(id) {
    return store.update(id, async (o) => {
      sameMode(o);
      if (!o.shipment) throw new InputError('Buy or record the label first.', {}, 409);
      if (!o.shipment.droppedOffAt) o.shipment.droppedOffAt = new Date().toISOString();
      await emailForSteps(o, restatus(o));
      log('dropped off', { id: o.id });
    });
  }

  // Admin: send one buyer email again (after a failure, or on request).
  async function resendEmail(id, body) {
    const kind = String(body?.kind || '');
    if (!BUYER_EMAILS.includes(kind)) throw new InputError(`kind must be one of ${BUYER_EMAILS.join(', ')}`);
    const o = await store.update(id, async (ord) => {
      sameMode(ord);
      if (kind === 'paid' && !ord.paidAt) throw new InputError('The order is not paid.', {}, 409);
      // Only what is true: "on the way" once the parcel is dropped off, "delivered" once the carrier says so.
      const step = { shipped: 'dropped_off', delivered: 'delivered' }[kind];
      if (step && !buildSteps(ord).steps.find((x) => x.key === step)?.done) {
        throw new InputError(kind === 'shipped' ? 'The parcel is not marked dropped off yet.' : 'The carrier has not said delivered yet.', {}, 409);
      }
      await emailBuyer(ord, kind, { again: true });
    });
    const st = o?.buyerEmails?.[kind];
    if (st?.failedAt && !st.sentAt) throw new InputError(`The email did not go: ${st.error}`, {}, 502);
    return o;
  }

  // What the admin list needs, one line per order. The full order (address, email) only comes with the detail.
  function adminRow(o) {
    return {
      id: o.id, mode: o.mode, status: o.status, createdAt: o.createdAt, paidAt: o.paidAt,
      organisation: o.buyer.organisation, name: o.address.name, cards: o.cards, design: orderDesign(o, cfg).name, country: o.address.country, countryName: countryName(o.address.country),
      city: o.address.city, totalCents: o.totals.totalCents, service: o.rate.service,
      tracking: o.shipment?.trackingNumber || null, labelMode: o.shipment?.mode || null,
      droppedOffAt: o.shipment?.droppedOffAt || null, labelUnclear: Boolean(o.labelAttempt?.ambiguous),
    };
  }

  // The full order for the admin detail, plus the steps the buyer sees.
  function adminView(o) {
    const s = buildSteps(o);
    return { ...o, design: o.design || { ...orderDesign(o, cfg), priceCents: o.totals.cardPriceCents }, countryName: countryName(o.address.country), orderUrl: `${cfg.publicBaseUrl}/cards/order/?id=${o.id}`, steps: s.steps, problem: s.problem, lastUpdate: s.lastUpdate };
  }

  async function refreshTracking(id) {
    return store.update(id, async (o) => {
      sameMode(o);
      if (!o.shipment) throw new InputError('No tracking number yet.', {}, 409);
      await applyTrack(o, await shippo.getTrack(o.shipment.carrier, o.shipment.trackingNumber));
    });
  }

  // A verified track_updated webhook. The body only says which parcel moved; the facts come from Shippo's API.
  async function onTrackWebhook(body, { trustBody = false } = {}) {
    const data = body?.data || {};
    const number = String(data.tracking_number || '');
    if (body?.event !== 'track_updated' || !number) return { ignored: 'not a track_updated event' };
    const o = store.findByTracking(number);
    if (!o) return { ignored: 'unknown tracking number' };
    if (o.mode !== cfg.mode) return { ignored: `a ${o.mode} order` };
    let track;
    try {
      track = await shippo.getTrack(o.shipment.carrier, number);
    } catch (e) {
      if (!trustBody) throw e;
      track = data;
    }
    await store.update(o.id, (ord) => applyTrack(ord, track));
    return { updated: o.id };
  }

  // What the buyer's page may see: no email, no street address.
  function publicView(o) {
    const s = buildSteps(o);
    return {
      id: o.id, mode: o.mode, status: o.status, createdAt: o.createdAt,
      organisation: o.buyer.organisation, cards: o.cards,
      design: orderDesign(o, cfg),
      destination: { city: o.address.city, country: o.address.country, countryName: countryName(o.address.country) },
      totals: o.totals,
      delivery: { service: o.rate.service, days: o.rate.days },
      payment: {
        status: o.paidAt ? 'paid' : o.status === 'expired' ? 'expired' : 'pending',
        // renewable: the invoice ran out but the order can still be paid; the page asks for a fresh invoice.
        renewable: o.status === 'expired' && o.invoice.expiredBy === 'flash' && renewable(o),
        payUntil: o.payUntil || o.invoice.expiresAt,
        // The service's clock, so the page counts down from these times and not from the phone's own clock.
        now: new Date().toISOString(),
        paidAt: o.paidAt,
        satoshis: o.invoice.satoshis,
        expiresAt: o.invoice.expiresAt,
        paymentRequest: o.paidAt || o.status === 'expired' ? null : o.invoice.paymentRequest,
      },
      shipment: o.shipment ? { carrier: o.shipment.carrier, service: o.shipment.service, trackingNumber: o.shipment.trackingNumber } : null,
      eta: o.tracking?.eta || null,
      ...s,
    };
  }

  // Check every unpaid order now and then, so a payment is recorded even if the buyer left.
  // One sweep at a time: a slow Flash must not stack sweeps on top of each other.
  let sweeping = false;
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      for (const o of store.list()) {
        if (o.mode === cfg.mode && (o.status === 'awaiting_payment' || lateCheckDue(o) || otherCheckDue(o))) await refreshPayment(o.id);
      }
    } finally {
      sweeping = false;
    }
  }

  return { quote, checkAddress, createOrder, refreshPayment, renewInvoice, simulatePaid, label, droppedOff, resendEmail, refreshTracking, testTrack, onTrackWebhook, publicView, adminRow, adminView, sweep, _quotes: quotes };
}
