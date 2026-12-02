// The order flow: quote, order with a Lightning invoice, payment, label, tracking, email.
import crypto from 'node:crypto';
import { addressRules, countryName, isAllowedCountry, regionValue } from './countries.js';
import { bufferedShippingCents, centsToSats, fallbackRate, formatUsd, totals } from './pricing.js';
import { newOrderId } from './store.js';
import { V2_COUNTRIES } from './shippo.js';
import { fold } from './countries.js';
import { buildSteps, slimEvent } from './tracking.js';

export class InputError extends Error {
  constructor(message, fields = {}, status = 400) {
    super(message);
    this.fields = fields;
    this.status = status;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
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

export function createOrders({ cfg, store, shippo, flash, mailer, log = () => {} }) {
  const quotes = new Map();

  function saveQuote(q) {
    quotes.set(q.id, q);
    if (quotes.size > 5000) quotes.delete(quotes.keys().next().value);
  }

  async function priced(rates, cards) {
    const satPrice = await flash.satPrice();
    return rates.map((r) => {
      const t = totals(cards, cfg.cardPriceCents, r.shippingCents);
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
    const base = { cards, cardPriceCents: cfg.cardPriceCents, cardsCents: cards * cfg.cardPriceCents, country: address.country, international: address.country !== 'US' };

    if (!full) {
      // Early estimate from the fixed table, before the address is filled in.
      const fb = fallbackRate(address.country, cards);
      return { ...base, complete: false, source: fb ? 'table' : 'none', rates: fb ? await priced([fb], cards) : [], fields: complete ? {} : fields };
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
    const q = { id: crypto.randomUUID(), key: quoteKey(cards, address), cards, address, rates, source, createdAt: Date.now() };
    if (rates.length) saveQuote(q);
    return { ...base, complete: true, quoteId: rates.length ? q.id : null, expiresInSec: cfg.quoteTtlSec, source, notice, rates: await priced(rates, cards) };
  }

  // Shippo's address check, asked when the buyer presses Pay. It never blocks: a country Shippo does not
  // cover, a failed call or a low-confidence answer all come back as 'skipped' or 'valid'.
  // 'suggest' carries a corrected address; 'invalid' carries Shippo's reasons. Answers are cached an hour.
  const checks = new Map();
  async function checkAddress(body) {
    const { address, fields } = readAddress(body?.address);
    if (Object.keys(fields).length) throw new InputError('Some fields need a fix.', fields);
    if (!cfg.addressValidation || !shippo.configured) return { status: 'skipped', reason: 'off' };
    if (!V2_COUNTRIES.has(address.country)) return { status: 'skipped', reason: 'country' };
    const key = quoteKey(0, address);
    const hit = checks.get(key);
    if (hit && Date.now() - hit.at < 3600_000) return hit.answer;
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
      log('address checked', { country: address.country, result: value || 'none', answer: answer.status });
    } catch (e) {
      log('address check failed', { country: address.country, error: e.message });
      return { status: 'skipped', reason: 'error' };
    }
    checks.set(key, { at: Date.now(), answer });
    if (checks.size > 2000) checks.delete(checks.keys().next().value);
    return answer;
  }

  async function createOrder(body, meta = {}) {
    const fields = {};
    const org = clean(body?.organisation, 120);
    if (!org) fields.organisation = 'Enter your community or organisation name.';
    const email = clean(body?.email, 160);
    if (!EMAIL_RE.test(email)) fields.email = 'Enter an email like name@example.com.';
    const c = readCards(body?.cards, cfg);
    if (c.error) fields.cards = c.error;
    const { address, fields: af } = readAddress(body?.address);
    Object.assign(fields, af);
    if (Object.keys(fields).length) throw new InputError('Some fields need a fix.', fields);

    const q = quotes.get(String(body?.quoteId || ''));
    if (!q || Date.now() - q.createdAt > cfg.quoteTtlSec * 1000 || q.key !== quoteKey(c.cards, address)) {
      throw new InputError('Your shipping price is out of date. We have fetched a new one.', {}, 409);
    }
    const rate = q.rates.find((r) => r.id === body?.rateId);
    if (!rate) throw new InputError('Choose a delivery option.', { rate: 'Choose a delivery option.' });

    const t = totals(c.cards, cfg.cardPriceCents, rate.shippingCents);
    const id = newOrderId();
    const invoice = await flash.createInvoice({
      amountCents: t.totalCents,
      memo: `Flashcard order ${id}: ${c.cards} cards`,
      expiresInMin: cfg.invoiceExpiryMin,
    });
    const now = new Date();
    const order = {
      id, mode: cfg.mode, status: 'awaiting_payment', createdAt: now.toISOString(),
      buyer: { organisation: org, email }, address, cards: c.cards, totals: t,
      rate: { id: rate.id, source: rate.source, carrier: rate.carrier, service: rate.service, serviceToken: rate.serviceToken || '', days: rate.days, carrierCents: rate.carrierCents ?? null, shippingCents: rate.shippingCents },
      invoice: { paymentRequest: invoice.paymentRequest, paymentHash: invoice.paymentHash, satoshis: invoice.satoshis ?? null, expiresAt: new Date(now.getTime() + cfg.invoiceExpiryMin * 60_000).toISOString() },
      paidAt: null, shipment: null, tracking: { events: [] }, emails: [], notes: [], ip: meta.ip || null,
    };
    quotes.delete(q.id);
    store.put(order);
    log('order created', { id, cards: c.cards, totalCents: t.totalCents, country: address.country });
    return order;
  }

  function orderEmail(o) {
    const a = o.address;
    const link = `${cfg.publicBaseUrl}/cards/order/?id=${o.id}`;
    return {
      to: cfg.mail.to,
      subject: `${cfg.mode === 'test' ? '[TEST] ' : ''}Flashcard order ${o.id}: ${o.cards} cards to ${countryName(a.country)}`,
      text: [
        `Paid ${o.paidAt}. Pack and ship this order.`, '',
        `Order: ${o.id}`, `Mode: ${o.mode}`,
        `Organisation: ${o.buyer.organisation}`, `Email: ${o.buyer.email}`, `Cards: ${o.cards}`, '',
        'Ship to:', a.name, a.street1, a.street2, [a.city, a.state, a.zip].filter(Boolean).join(', '), countryName(a.country), '',
        `Delivery paid for: ${o.rate.service} (${o.rate.days || 'no estimate'}), ${o.rate.source === 'live' ? 'live rate' : 'fixed table rate'}`,
        `Cards: ${formatUsd(o.totals.cardsCents)} (${o.cards} x ${formatUsd(o.totals.cardPriceCents)})`,
        `Shipping: ${formatUsd(o.totals.shippingCents)}`,
        `Total: ${formatUsd(o.totals.totalCents)}${o.invoice.satoshis ? ` (${o.invoice.satoshis} sats)` : ''}`,
        `Payment hash: ${o.invoice.paymentHash}`, '',
        'Label by API: POST /api/cards/admin/orders/' + o.id + '/label {"mode":"api"}',
        'Label by hand: POST /api/cards/admin/orders/' + o.id + '/label {"mode":"manual","carrier":"usps","trackingNumber":"..."}', '',
        `Buyer's order page: ${link}`,
      ].filter((l) => l !== undefined).join('\n').replace(/\n{3,}/g, '\n\n'),
    };
  }

  async function markPaid(o, how) {
    if (o.paidAt) return;
    o.paidAt = new Date().toISOString();
    o.status = 'paid';
    o.notes.push(`${o.paidAt} paid (${how})`);
    try {
      const sent = await mailer.send(orderEmail(o));
      o.emails.push({ at: new Date().toISOString(), to: cfg.mail.to, via: mailer.name, id: sent?.id || null });
    } catch (e) {
      o.notes.push(`${new Date().toISOString()} order email failed: ${e.message}`);
      log('order email failed', { id: o.id, error: e.message });
    }
    log('order paid', { id: o.id, how });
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
  async function refreshPayment(id, { force = false } = {}) {
    return store.update(id, async (o) => {
      const late = lateCheckDue(o);
      if (o.status !== 'awaiting_payment' && !late) return false;
      const last = o.invoice.checkedAt ? Date.parse(o.invoice.checkedAt) : 0;
      if (!force && Date.now() - last < (late ? LATE_CHECK_MS : 2000)) return false;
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
      } else if (!late && Date.now() > Date.parse(o.invoice.expiresAt) + 5 * 60_000) {
        o.status = 'expired';
        o.invoice.expiredBy = 'clock';
      }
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
    const s = buildSteps(o);
    o.status = s.problem ? 'problem' : (s.steps.filter((x) => x.done).at(-1)?.key || o.status);
  }

  // A Shippo call with no answer (timeout, network) or a 5xx may hide a label that was bought anyway.
  const ambiguous = (e) => !(e instanceof InputError) && (!e.status || e.status >= 500);

  async function buyLabelByApi(o, body) {
    if (!shippo.configured) throw new InputError('Shippo is not configured.', {}, 409);
    if (o.labelAttempt?.ambiguous && body?.force !== true) {
      throw new InputError(`A label purchase at ${o.labelAttempt.at} ended without a clear answer (${o.labelAttempt.error}). Check the Shippo dashboard for a label on this order; if there is none, send "force": true.`, {}, 409);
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
      throw new InputError(`The paid service (${o.rate.service}) is not offered now. Choose one with "serviceToken": ${offered}`, {}, 409);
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
      if (o.mode !== cfg.mode) throw new InputError(`This is a ${o.mode} order and the service runs in ${cfg.mode} mode.`, {}, 409);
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

  async function refreshTracking(id) {
    return store.update(id, async (o) => {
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
      destination: { city: o.address.city, country: o.address.country, countryName: countryName(o.address.country) },
      totals: o.totals,
      delivery: { service: o.rate.service, days: o.rate.days },
      payment: {
        status: o.paidAt ? 'paid' : o.status === 'expired' ? 'expired' : 'pending',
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
        if (o.status === 'awaiting_payment' || lateCheckDue(o)) await refreshPayment(o.id);
      }
    } finally {
      sweeping = false;
    }
  }

  return { quote, checkAddress, createOrder, refreshPayment, simulatePaid, label, refreshTracking, testTrack, onTrackWebhook, publicView, sweep, _quotes: quotes };
}
