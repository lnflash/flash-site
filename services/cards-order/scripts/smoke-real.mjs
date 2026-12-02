// One run against the real services in test mode: Shippo test mode and the Flash TEST instance.
// Real quotes for Jamaica, the US, Nigeria and Indonesia at each parcel band, then one order with a real
// TEST Lightning invoice. Stops there: nothing is paid.
// With --label it then marks that order paid (test mode only), buys a real Shippo test-mode label and
// follows Shippo's SHIPPO_TRANSIT test tracking number.
//
//   node scripts/smoke-real.mjs [--label]
// Uses SHIPPO_API_KEY_FILE (default ~/.config/shippo/test_key) and FLASH_PAYEE_USERNAME (default forgeios).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-order-smoke-'));
Object.assign(process.env, {
  MODE: 'test',
  DATA_DIR: DATA,
  SHIPPO_API_URL: process.env.SHIPPO_API_URL || 'https://api.goshippo.com',
  SHIPPO_API_KEY_FILE: process.env.SHIPPO_API_KEY_FILE || '~/.config/shippo/test_key',
  FLASH_API_URL: process.env.FLASH_API_URL || 'https://api.test.flashapp.me/graphql',
  FLASH_PAYEE_USERNAME: process.env.FLASH_PAYEE_USERNAME || (process.env.FLASH_WALLET_ID ? '' : 'forgeios'),
  MAIL_TRANSPORT: 'outbox',
});

const { loadConfig } = await import('../src/config.js');
const { createStore } = await import('../src/store.js');
const { createShippo } = await import('../src/shippo.js');
const { createFlash } = await import('../src/flash.js');
const { createMailer } = await import('../src/mailer.js');
const { createOrders } = await import('../src/orders.js');
const { formatUsd } = await import('../src/pricing.js');

const cfg = loadConfig();
if (!cfg.shippo.apiKey.startsWith('shippo_test_')) { console.log('Needs a Shippo test key (shippo_test_...)'); process.exit(1); }
const store = createStore(DATA);
const flash = createFlash(cfg);
const orders = createOrders({ cfg, store, shippo: createShippo(cfg), flash, mailer: createMailer(cfg), log: (m, x) => console.log('  log:', m, JSON.stringify(x)) });

const ADDR = {
  JM: { name: 'Keisha Brown', street1: '12 Hope Road', city: 'Kingston', state: 'St. Andrew', country: 'JM' },
  US: { name: 'Ana Ruiz', street1: '500 Market St', city: 'San Francisco', state: 'CA', zip: '94105', country: 'US' },
  NG: { name: 'Tunde Ade', street1: '10 Broad Street', city: 'Lagos', state: 'Lagos', country: 'NG' },
  ID: { name: 'Budi Santoso', street1: 'Jl. Sudirman No. 1', city: 'Jakarta', state: 'Jakarta', zip: '10220', country: 'ID' },
};
let ok = true;
try {
  console.log(`Shippo ${cfg.shippo.apiUrl} (test key), Flash ${cfg.flash.apiUrl} payee ${cfg.flash.payeeUsername || 'by wallet id'}\n`);
  for (const [c, address] of Object.entries(ADDR)) {
    for (const cards of [10, 50, 200]) {
      const q = await orders.quote({ cards, address });
      const line = q.rates.map((r) => `${r.service} ${r.days || '?'} ${formatUsd(r.shippingCents)}`).join(' | ');
      console.log(`${c} ${String(cards).padStart(3)} cards: ${q.source.padEnd(5)} ${line}  total ${q.rates[0] ? formatUsd(q.rates[0].totalCents) : '-'}`);
      if (q.source !== 'live') ok = false;
    }
  }

  // Shippo's address check, as the Pay button asks it (US with a misspelt city, one it cannot find, and the rest)
  const checks = { ...ADDR, 'US typo': { ...ADDR.US, street1: '215 Clayton', city: 'San Fransisco', zip: '94117' }, 'US unknown': { ...ADDR.US, street1: '99999 Nowhere Blvd' } };
  for (const [k, address] of Object.entries(checks)) {
    const r = await orders.checkAddress({ address });
    console.log(`check ${k}: ${r.status}${r.reason ? ' (' + r.reason + ')' : ''}${r.suggestion ? ' -> ' + [r.suggestion.street1, r.suggestion.city, r.suggestion.zip].join(', ') : ''}${r.reasons?.length ? ' | ' + r.reasons[0] : ''}`);
  }

  const q = await orders.quote({ cards: 25, address: ADDR.JM });
  const o = await orders.createOrder({ cards: 25, organisation: 'Smoke test', email: 'smoke@example.com', address: ADDR.JM, quoteId: q.quoteId, rateId: q.rates[0].id });
  const status = await flash.paymentStatus(o.invoice.paymentRequest);
  console.log(`\nOrder ${o.id}: ${formatUsd(o.totals.totalCents)}, invoice ${o.invoice.paymentRequest.slice(0, 12)}... ${o.invoice.satoshis} sats, Flash status ${status}`);
  if (!/^ln/.test(o.invoice.paymentRequest) || status !== 'PENDING') ok = false;

  if (process.argv.includes('--label')) {
    await orders.simulatePaid(o.id);
    const labelled = await orders.label(o.id, { mode: 'api' });
    console.log(`Label (Shippo test mode): ${labelled.shipment.service}, tracking ${labelled.shipment.trackingNumber}, label ${labelled.shipment.labelUrl ? new URL(labelled.shipment.labelUrl).host : 'none'}`);
    const tracked = await orders.testTrack(o.id, { number: 'SHIPPO_TRANSIT' });
    console.log('Steps:', orders.publicView(tracked).steps.map((s) => `${s.label}${s.done ? ' (done)' : ''}`).join(', '));
    const mail = fs.readdirSync(path.join(DATA, 'outbox'));
    console.log(`Outbox: ${mail.length} email(s) for ${cfg.mail.to}`);
    if (!labelled.shipment.trackingNumber) ok = false;
  }
} catch (e) {
  ok = false;
  console.log('FAILED:', e.message, e.fields ? JSON.stringify(e.fields) : '');
} finally {
  fs.rmSync(DATA, { recursive: true, force: true });
}
console.log(ok ? '\nsmoke: ok' : '\nsmoke: FAILED');
process.exit(ok ? 0 : 1);
