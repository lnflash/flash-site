// A local stand-in for Shippo's API, shaped like the documented objects, for building and testing
// before the owner's Shippo account exists. Switching to the real test key is a config change:
// SHIPPO_API_URL=https://api.goshippo.com and SHIPPO_API_KEY_FILE=~/.config/shippo/test_key.
//
// Implements: POST /addresses/, POST /shipments/ (rates), POST /transactions/ (labels),
// POST /tracks/, GET /tracks/:carrier/:number, and track_updated webhooks.
// Test controls: POST /__mock/fail {"on":true}, POST /__mock/advance {"trackingNumber","status","substatus","details","city","state","country"}.
import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.MOCK_SHIPPO_PORT || 8791);
const WEBHOOK_URL = process.env.MOCK_SHIPPO_WEBHOOK_URL || ''; // where track_updated goes
const HMAC_SECRET = process.env.MOCK_SHIPPO_HMAC_SECRET || '';
let failing = process.env.MOCK_SHIPPO_FAIL === '1';

const rates = new Map();
const tracks = new Map();
const oid = () => crypto.randomBytes(16).toString('hex');
const now = () => new Date().toISOString();

const ZONE = (c) => (c === 'US' ? 'US' : ['NG', 'MW', 'UG', 'KE', 'GH', 'ZA', 'TZ', 'RW'].includes(c) ? 'AF' : ['ID', 'PH', 'IN', 'TH', 'VN', 'MY'].includes(c) ? 'AS' : 'INT');

// Made-up but plausible carrier prices by zone and weight (grams).
function ratesFor(to, grams) {
  const kg = grams / 1000;
  const z = ZONE(to.country);
  if (z === 'US') {
    // A ZIP+4 (as the address check suggests) costs a little more, so the e2e sees a total change.
    const plus = /-\d{4}$/.test(to.zip || '') ? 1.1 : 0;
    return [
      { provider: 'USPS', name: 'Ground Advantage', token: 'usps_ground_advantage', amount: 5.4 + plus + kg * 4, days: 4, terms: 'Delivery in 2 to 5 business days.' },
      { provider: 'USPS', name: 'Priority Mail', token: 'usps_priority', amount: 9.85 + kg * 6, days: 2, terms: 'Delivery in 1 to 3 business days.' },
      { provider: 'UPS', name: 'Ground', token: 'ups_ground', amount: 11.2 + kg * 5, days: 3, terms: '' },
    ];
  }
  const base = z === 'AF' ? 24 : z === 'AS' ? 21 : 17;
  return [
    { provider: 'USPS', name: 'First-Class Package International', token: 'usps_first_class_package_international_service', amount: base + kg * 14, days: 14, terms: 'Delivery times vary.' },
    { provider: 'USPS', name: 'Priority Mail International', token: 'usps_priority_mail_international', amount: base + 14 + kg * 18, days: 8, terms: '' },
    { provider: 'DHL Express', name: 'Express Worldwide', token: 'dhl_express_worldwide', amount: base * 2.4 + kg * 22, days: 3, terms: '' },
  ];
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function fireWebhook(track) {
  if (!WEBHOOK_URL) return { sent: false };
  const body = JSON.stringify({ event: 'track_updated', test: true, data: track });
  const headers = { 'Content-Type': 'application/json' };
  if (HMAC_SECRET) {
    const t = Math.floor(Date.now() / 1000);
    headers['Shippo-Auth-Signature'] = `t=${t},v1=${crypto.createHmac('sha256', HMAC_SECRET).update(`${t}.${body}`).digest('hex')}`;
  }
  const r = await fetch(WEBHOOK_URL, { method: 'POST', headers, body });
  return { sent: true, status: r.status, body: await r.json().catch(() => null) };
}

function trackObject(carrier, number) {
  const key = `${carrier}/${number}`;
  if (!tracks.has(key)) {
    const ev = { object_id: oid(), object_created: now(), object_updated: now(), status: 'PRE_TRANSIT', status_details: 'The shipping label has been created.', status_date: now(), substatus: { code: 'information_received', text: 'Information about the package received.', action_required: false }, location: { city: 'San Francisco', state: 'CA', zip: '94117', country: 'US' } };
    tracks.set(key, { carrier, tracking_number: number, eta: null, original_eta: null, servicelevel: {}, metadata: '', address_from: null, address_to: null, messages: [], transaction: null, tracking_status: ev, tracking_history: [ev] });
  }
  return tracks.get(key);
}

// Shippo's test tracking numbers (carrier "shippo"), as the real test API answers them: a few days back.
const ago = (d) => new Date(Date.now() - d * 86400_000).toISOString();
const cev = (status, sub, details, d, city) => ({ object_id: oid(), status, status_details: details, status_date: ago(d), substatus: sub ? { code: sub, text: sub.replace(/_/g, ' '), action_required: false } : null, location: { city, state: '', zip: '', country: 'US' } });
function canned(number, evs) {
  return () => { const h = evs(); return { carrier: 'shippo', tracking_number: number, eta: null, tracking_status: h.at(-1), tracking_history: h, test: true }; };
}
const CANNED = {
  SHIPPO_PRE_TRANSIT: canned('SHIPPO_PRE_TRANSIT', () => [cev('PRE_TRANSIT', 'information_received', 'Label created', 4, 'San Francisco')]),
  SHIPPO_TRANSIT: canned('SHIPPO_TRANSIT', () => [cev('PRE_TRANSIT', 'information_received', 'Label created', 4, 'San Francisco'), cev('TRANSIT', 'package_accepted', 'Accepted at the origin facility', 3, 'San Francisco'), cev('TRANSIT', 'package_departed', 'Departed the facility', 2, 'Miami')]),
  SHIPPO_DELIVERED: canned('SHIPPO_DELIVERED', () => [cev('PRE_TRANSIT', 'information_received', 'Label created', 4, 'San Francisco'), cev('TRANSIT', 'package_accepted', 'Accepted at the origin facility', 3, 'San Francisco'), cev('TRANSIT', 'out_for_delivery', 'Out for delivery', 1, 'Kingston'), cev('DELIVERED', 'delivered', 'Delivered', 0.5, 'Kingston')]),
  SHIPPO_FAILURE: canned('SHIPPO_FAILURE', () => [cev('PRE_TRANSIT', 'information_received', 'Label created', 4, 'San Francisco'), cev('FAILURE', 'package_undeliverable', 'The parcel could not be delivered', 1, 'Kingston')]),
};

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString();
  const body = raw ? JSON.parse(raw) : {};
  const p = req.url.split('?')[0];

  if (p === '/__mock/fail') { failing = Boolean(body.on); return json(res, 200, { failing }); }
  if (p === '/__mock/advance') {
    const t = [...tracks.values()].find((x) => x.tracking_number === body.trackingNumber);
    if (!t) return json(res, 404, { error: 'unknown tracking number' });
    const ev = { object_id: oid(), object_created: now(), object_updated: now(), status: body.status, status_details: body.details || '', status_date: body.date || now(), substatus: body.substatus ? { code: body.substatus, text: body.substatus.replace(/_/g, ' '), action_required: false } : null, location: { city: body.city || '', state: body.state || '', zip: '', country: body.country || '' } };
    t.tracking_history.push(ev);
    t.tracking_status = ev;
    return json(res, 200, await fireWebhook(t));
  }

  if (!String(req.headers.authorization || '').startsWith('ShippoToken ')) return json(res, 401, { detail: 'Authentication credentials were not provided.' });
  if (failing) return json(res, 503, { detail: 'Service unavailable (mock failure).' });

  if (req.method === 'GET' && p === '/v2/addresses/validate') {
    // Shaped like Shippo's v2 answer. "Fransisco" gets a correction, "Nowhere" is not found.
    const q = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
    if (!['US', 'GB', 'ID', 'CA', 'IN', 'MX'].includes(q.country_code)) return json(res, 422, { detail: [{ type: 'enum', loc: ['query', 'country_code'], msg: 'Input should be ...' }] });
    if (/nowhere/i.test(q.address_line_1 || '')) {
      return json(res, 200, { original_address: q, analysis: { validation_result: { value: 'invalid', reasons: [{ code: 'address_not_found', type: 'error', description: 'Address is not present in the database.' }] }, address_type: 'unknown', changed_attributes: [] } });
    }
    if (/fransisco/i.test(q.city_locality || '')) {
      const rec = { ...q, address_line_1: (q.address_line_1 || '').replace(/\bst\b\.?$/i, '').trim() + ' St', city_locality: 'San Francisco', postal_code: (q.postal_code || '') + '-1913', confidence_result: { score: 'high', code: 'postal_data_match', description: 'Matched' } };
      return json(res, 200, { original_address: q, recommended_address: rec, analysis: { validation_result: { value: 'partially_valid', reasons: [{ code: 'city_state_corrected', type: 'correction', description: 'The spelling of the city name has been corrected.' }] }, changed_attributes: ['city_locality', 'postal_code'] } });
    }
    return json(res, 200, { original_address: q, analysis: { validation_result: { value: 'valid', reasons: [{ code: 'address_found', type: 'info', description: 'Address found.' }] }, changed_attributes: [] } });
  }

  if (req.method === 'POST' && p === '/addresses/') {
    const valid = !/invalid/i.test(body.street1 || '');
    return json(res, 201, { object_id: oid(), is_complete: true, ...body, validation_results: { is_valid: valid, messages: valid ? [] : [{ source: 'USPS', code: 'Address Not Found', text: 'The address as submitted could not be found.' }] } });
  }

  if (req.method === 'POST' && p === '/shipments/') {
    const parcel = body.parcels?.[0] || {};
    const grams = parcel.mass_unit === 'g' ? Number(parcel.weight) : Number(parcel.weight) * 1000;
    if (!body.address_to?.zip) {
      return json(res, 201, { object_id: oid(), status: 'SUCCESS', rates: [], messages: [{ source: 'USPS', code: '', text: 'Attribute "address_to.zip" must not be empty.' }] });
    }
    if (body.address_to?.country !== 'US' && !body.customs_declaration) {
      return json(res, 201, { object_id: oid(), status: 'SUCCESS', rates: [], messages: [{ source: 'USPS', code: '', text: 'Customs declaration is required for international shipments.' }] });
    }
    const shipmentId = oid();
    const list = ratesFor(body.address_to || {}, grams).map((r) => {
      const rate = { object_id: oid(), shipment: shipmentId, _intl: body.address_to?.country !== 'US', _eel: body.customs_declaration?.eel_pfc, amount: r.amount.toFixed(2), currency: 'USD', amount_local: r.amount.toFixed(2), currency_local: 'USD', provider: r.provider, servicelevel: { name: r.name, token: r.token }, estimated_days: r.days, duration_terms: r.terms, attributes: [], test: true };
      rates.set(rate.object_id, rate);
      return rate;
    });
    const cheap = list.reduce((a, b) => (Number(b.amount) < Number(a.amount) ? b : a));
    const fast = list.reduce((a, b) => (b.estimated_days < a.estimated_days ? b : a));
    cheap.attributes.push('CHEAPEST');
    fast.attributes.push('FASTEST');
    return json(res, 201, { object_id: shipmentId, status: 'SUCCESS', address_from: body.address_from, address_to: body.address_to, parcels: body.parcels, rates: list, messages: [], test: true });
  }

  if (req.method === 'POST' && p === '/transactions/') {
    const rate = rates.get(body.rate);
    if (!rate) return json(res, 201, { object_id: oid(), status: 'ERROR', messages: [{ text: 'Rate not found or expired.' }] });
    if (rate._intl && !rate._eel) return json(res, 201, { object_id: oid(), status: 'ERROR', messages: [{ text: 'Attribute "customs_declaration.eel_pfc" must not be empty.' }] });
    const number = rate.provider === 'USPS' ? '9400' + String(Date.now()).padStart(18, '0') : 'JD' + String(Date.now()).slice(-10);
    const carrier = rate.provider === 'USPS' ? 'usps' : 'dhl_express';
    trackObject(carrier, number);
    return json(res, 201, { object_id: oid(), status: 'SUCCESS', rate: rate.object_id, tracking_number: number, tracking_status: 'UNKNOWN', tracking_url_provider: `https://example.invalid/track/${number}`, label_url: `http://127.0.0.1:${PORT}/labels/${number}.pdf`, messages: [], test: true });
  }

  if (req.method === 'POST' && p === '/tracks/') return json(res, 201, trackObject(body.carrier, body.tracking_number));

  const m = p.match(/^\/tracks\/([^/]+)\/([^/]+)\/?$/);
  if (req.method === 'GET' && m && m[1] === 'shippo' && Object.hasOwn(CANNED, m[2]) && typeof CANNED[m[2]] === 'function') return json(res, 200, CANNED[m[2]]());
  if (req.method === 'GET' && m) {
    const t = tracks.get(`${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`);
    return t ? json(res, 200, t) : json(res, 404, { detail: 'Not found.' });
  }

  json(res, 404, { detail: 'Not found.' });
});

server.listen(PORT, '127.0.0.1', () => console.log(`shippo mock on http://127.0.0.1:${PORT} webhook=${WEBHOOK_URL || 'off'} hmac=${HMAC_SECRET ? 'on' : 'off'}`));
