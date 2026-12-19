// The three buyer emails and the .eml writer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carrierName, deliveredEmail, paidEmail, shippedEmail } from '../src/emails.js';
import { toEml } from '../src/mailer.js';

const cfg = { publicBaseUrl: 'https://getflash.io', mail: { replyTo: 'card@getflash.io' } };
function order(extra = {}) {
  return {
    id: 'abcdefghjkmnpqrs', mode: 'live', cards: 25,
    buyer: { organisation: 'Club <b>&</b> "Co"', email: 'club@example.com' },
    address: { name: 'Keisha Brown', street1: '12 Hope Road', street2: '', city: 'Kingston', state: 'St. Andrew', zip: '', country: 'JM' },
    totals: { cardsCents: 12500, cardPriceCents: 500, shippingCents: 3800, totalCents: 16300 },
    rate: { service: 'USPS Priority Mail International', days: '6 to 10 days' },
    paidAt: '2026-12-02T10:00:00Z',
    shipment: { mode: 'api', carrier: 'USPS', service: 'USPS Priority Mail International', trackingNumber: '9400111899223344556677', labelAt: '2026-12-02T12:00:00Z' },
    tracking: { events: [] },
    ...extra,
  };
}
const all = (o) => [paidEmail(o, cfg), shippedEmail(o, cfg), deliveredEmail(o, cfg)];
const LINK = 'https://getflash.io/cards/order/?id=abcdefghjkmnpqrs';

test('paid email: who, what, total and the order link', () => {
  const m = paidEmail(order(), cfg);
  assert.equal(m.to, 'club@example.com');
  assert.equal(m.replyTo, 'card@getflash.io');
  assert.equal(m.subject, 'eCash Card order abcdefghjkmnpqrs: payment received');
  for (const s of ['25 eCash Cards: $125', 'Shipping: $38', 'Shipping method: USPS Priority Mail International', 'Total: $163', 'Ship to: Kingston, Jamaica', LINK]) {
    assert.ok(m.text.includes(s), s);
  }
  assert.ok(m.html.includes('$163') && m.html.includes(LINK));
});

test('shipped email: carrier, tracking number, import tax line abroad only', () => {
  const m = shippedEmail(order(), cfg);
  assert.equal(m.subject, 'eCash Card order abcdefghjkmnpqrs: shipped');
  assert.ok(m.text.includes('Carrier: USPS') && m.text.includes('Tracking number: 9400111899223344556677'));
  assert.ok(m.text.includes('Import taxes'));
  const us = shippedEmail(order({ address: { ...order().address, country: 'US', city: 'Austin' } }), cfg);
  assert.ok(!us.text.includes('Import taxes'));
  const hand = shippedEmail(order({ shipment: { ...order().shipment, mode: 'manual', carrier: 'dhl_express' } }), cfg);
  assert.ok(hand.text.includes('Carrier: DHL Express'));
});

test('delivered email: the carrier date', () => {
  const o = order({ tracking: { events: [{ status: 'DELIVERED', substatus: 'delivered', date: '2026-12-15T13:40:00Z', where: 'Kingston', text: 'Delivered' }] } });
  const m = deliveredEmail(o, cfg);
  assert.equal(m.subject, 'eCash Card order abcdefghjkmnpqrs: delivered');
  assert.ok(m.text.includes('delivered on December 15, 2026'), m.text);
});

test('every email: escaped HTML, one link, no images, no street, house style', () => {
  for (const m of all(order())) {
    assert.ok(!m.html.includes('<b>&</b>') && m.html.includes('Club &lt;b&gt;&amp;&lt;/b&gt; &quot;Co&quot;'));
    assert.deepEqual([...m.html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]), [LINK]);
    assert.equal([...m.text.matchAll(/https?:\/\//g)].length, 1);
    assert.ok(!/<img|url\(|<script/i.test(m.html));
    for (const body of [m.text, m.html]) {
      assert.ok(!body.includes('12 Hope Road') && !body.includes('Keisha'));
      assert.ok(!/—|\bcrypto/i.test(body));
    }
    assert.ok(!/[\r\n]/.test(m.subject));
  }
});

test('test orders say so in the subject and the body', () => {
  for (const m of all(order({ mode: 'test' }))) {
    assert.ok(m.subject.startsWith('[TEST] '));
    assert.ok(m.text.startsWith('This is a test order.'));
    assert.ok(m.html.includes('>TEST<'));
  }
});

test('carrier names', () => {
  assert.equal(carrierName('usps'), 'USPS');
  assert.equal(carrierName('USPS'), 'USPS');
  assert.equal(carrierName('DHL Express'), 'DHL Express');
  assert.equal(carrierName('royal_mail'), 'Royal Mail');
});

test('.eml: plain text alone, or text and HTML as multipart/alternative', () => {
  const plain = toEml('A <a@x.io>', { to: 'b@y.io', subject: 'S', text: 'hello' });
  assert.match(plain, /^From: A <a@x.io>\r\nTo: b@y.io\r\nSubject: S\r\n/);
  assert.ok(plain.includes('Content-Type: text/plain; charset=utf-8') && !plain.includes('multipart'));
  const both = toEml('A <a@x.io>', { to: 'b@y.io', subject: 'S', text: 'hello', html: '<p>hello</p>', replyTo: 'r@z.io' });
  const b = both.match(/boundary="([^"]+)"/)[1];
  assert.ok(both.includes('Reply-To: r@z.io'));
  assert.equal(both.split(`--${b}`).length, 4);
  assert.ok(both.includes('Content-Type: text/html; charset=utf-8') && both.trimEnd().endsWith(`--${b}--`));
});

test('no organisation name: every email greets the recipient by name, with nothing empty or undefined', () => {
  const o = order({ buyer: { organisation: '', email: 'club@example.com' } });
  for (const m of all(o)) {
    assert.ok(m.text.startsWith('Hi Keisha Brown,\n'), m.text.slice(0, 40));
    assert.ok(m.html.includes('Hi Keisha Brown,'));
    for (const bad of ['undefined', 'Hi ,', 'Hi  ', '()', ' ,']) assert.ok(!m.text.includes(bad) && !m.html.includes(bad), bad);
  }
});

test('one card reads as one card in every email', () => {
  const o = order({ cards: 1, totals: { cardsCents: 1000, cardPriceCents: 1000, shippingCents: 700, totalCents: 1700 } });
  const [paid, shipped, delivered] = all(o);
  assert.ok(paid.text.includes('Your order for 1 eCash Card is paid.'));
  assert.ok(paid.text.includes('1 eCash Card: $10'));
  assert.ok(shipped.html.includes('Your eCash Card has shipped.') && shipped.text.includes('Your order of 1 eCash Card shipped'));
  assert.ok(delivered.html.includes('Your eCash Card was delivered.'));
  for (const m of [paid, shipped, delivered]) assert.ok(!/\b1 eCash Cards\b/.test(m.text + m.html), m.subject);
});
