// The three emails a buyer gets: paid, on the way, delivered. Plain text plus simple HTML.
// No images, no remote content, no tracking. The order page link is the only link, and it is the only
// private thing in them besides the buyer's organisation name. Subjects carry the order id and nothing
// the buyer typed, so no header can be injected through them.
import { countryName } from './countries.js';
import { formatUsd } from './pricing.js';
import { buildSteps } from './tracking.js';
import { orderDesign } from './designs.js';

export const BUYER_EMAILS = ['paid', 'shipped', 'delivered'];

const CARRIERS = { usps: 'USPS', ups: 'UPS', fedex: 'FedEx', dhl_express: 'DHL Express', dhl_ecommerce: 'DHL eCommerce', canada_post: 'Canada Post' };
export function carrierName(c) {
  // Shippo rates name the carrier ("USPS", "DHL Express"); a hand label uses Shippo's token ("dhl_express").
  const s = String(c || '');
  const k = s.toLowerCase().replace(/\s+/g, '_');
  if (CARRIERS[k]) return CARRIERS[k];
  if (/[A-Z]/.test(s)) return s;
  return s.replace(/_/g, ' ').replace(/\b\w/g, (x) => x.toUpperCase());
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function day(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

export function orderLink(o, cfg) {
  return `${cfg.publicBaseUrl}/cards/order/?id=${o.id}`;
}

const FONT = "Inter, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const INK = '#0F1216';
const INK_2 = '#5E6470';
const ACCENT = '#007856';
const LINE = '#ECEEF2';

// One layout for all three. `rows` is a list of [label, value] pairs; `paras` are plain sentences.
function html({ title, intro, rows = [], paras = [], link, test }) {
  const p = (t) => `<p style="margin:0 0 14px;font:400 15px/1.55 ${FONT};color:${INK}">${escapeHtml(t)}</p>`;
  const table = rows.length ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:4px 0 18px">${rows.map(([k, v], i) => `<tr><td style="padding:9px 0;border-top:${i ? `1px solid ${LINE}` : '0'};font:400 14px/1.4 ${FONT};color:${INK_2};white-space:nowrap;vertical-align:top">${escapeHtml(k)}</td><td align="right" style="padding:9px 0 9px 12px;vertical-align:top;border-top:${i ? `1px solid ${LINE}` : '0'};font:600 14px/1.4 ${FONT};color:${INK}">${escapeHtml(v)}</td></tr>`).join('')}</table>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#F3F5F8">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#F3F5F8"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:480px">
<tr><td style="padding:0 4px 14px;font:800 22px/1 ${FONT};letter-spacing:-0.03em;color:${INK}">Flash${test ? ` <span style="display:inline-block;vertical-align:middle;margin-left:6px;padding:3px 7px;border-radius:6px;background:#FFF4D6;color:#7A4B00;font:700 11px/1 ${FONT};letter-spacing:0.04em">TEST</span>` : ''}</td></tr>
<tr><td style="background:#FFFFFF;border:1px solid ${LINE};border-radius:16px;padding:24px 22px">
<h1 style="margin:0 0 12px;font:700 21px/1.25 ${FONT};letter-spacing:-0.02em;color:${INK}">${escapeHtml(title)}</h1>
${intro.map(p).join('')}${table}${paras.map(p).join('')}
<p style="margin:6px 0 18px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:13px 20px;border-radius:12px;background:${ACCENT};color:#FFFFFF;font:600 15px/1 ${FONT};text-decoration:none">See your order</a></p>
<p style="margin:0;font:400 13px/1.5 ${FONT};color:${INK_2}">Questions? Reply to this email or write to card@getflash.io.</p>
</td></tr>
<tr><td style="padding:14px 4px 0;font:400 12px/1.5 ${FONT};color:${INK_2}">Flash. You get this email because you ordered eCash Cards on getflash.io.</td></tr>
</table></td></tr></table></body></html>`;
}

function text({ greet, intro, rows = [], paras = [], link }) {
  return [
    greet, '',
    ...intro.flatMap((t) => [t, '']),
    ...(rows.length ? [...rows.map(([k, v]) => `${k}: ${v}`), ''] : []),
    ...paras.flatMap((t) => [t, '']),
    'See your order:', link, '',
    'Questions? Reply to this email or write to card@getflash.io.', '',
    'Flash',
  ].join('\n');
}

function build(o, cfg, { subject, title, intro, rows, paras }) {
  const test = o.mode === 'test';
  const link = orderLink(o, cfg);
  const greet = `Hi ${o.buyer.organisation || o.address.name},`; // the organisation is optional
  return {
    to: o.buyer.email,
    replyTo: cfg.mail.replyTo || 'card@getflash.io',
    subject: `${test ? '[TEST] ' : ''}${subject}`,
    text: (test ? 'This is a test order. Nothing was charged or shipped.\n\n' : '') + text({ greet, intro, rows, paras, link }),
    html: html({ title, intro: [greet, ...(test ? ['This is a test order. Nothing was charged or shipped.'] : []), ...intro], rows, paras, link, test }),
  };
}

// One card, or many: "1 eCash Card", "3 eCash Cards".
const cardsWord = (n) => (n === 1 ? 'eCash Card' : 'eCash Cards');
const intl = (o) => o.address.country !== 'US';
const shipLine = (o) => [o.address.city, countryName(o.address.country)].filter(Boolean).join(', ');

export function paidEmail(o, cfg) {
  const t = o.totals;
  return build(o, cfg, {
    subject: `eCash Card order ${o.id}: payment received`,
    title: 'Thank you. We have your payment.',
    intro: [`Your order for ${o.cards} ${cardsWord(o.cards)} is paid.`],
    rows: [
      ['Order', o.id],
      ['Design', orderDesign(o, cfg).name],
      [`${o.cards} ${cardsWord(o.cards)}`, formatUsd(t.cardsCents)],
      ['Shipping', formatUsd(t.shippingCents)],
      ['Shipping method', o.rate.service],
      ['Total', formatUsd(t.totalCents)],
      ['Ship to', shipLine(o)],
    ],
    paras: ['Made to order. Ships within 2 business days. When it ships, we email you the tracking number.'],
  });
}

export function shippedEmail(o, cfg) {
  const s = o.shipment || {};
  const rows = [
    ['Order', o.id],
    ['Carrier', carrierName(s.carrier)],
    ['Service', s.service || o.rate.service],
    ['Tracking number', s.trackingNumber],
  ];
  if (o.rate.days) rows.push(['Estimated delivery', `${o.rate.days} after it ships`]);
  return build(o, cfg, {
    subject: `eCash Card order ${o.id}: shipped`,
    title: o.cards === 1 ? 'Your eCash Card has shipped.' : 'Your eCash Cards have shipped.',
    intro: [`Your order of ${o.cards} ${cardsWord(o.cards)} shipped with ${carrierName(s.carrier)}.`],
    rows,
    paras: [
      'Track your order on your order page. It shows each step as the carrier scans the parcel.',
      ...(intl(o) ? ['Import taxes, if your country charges any, are paid on delivery.'] : []),
    ],
  });
}

export function deliveredEmail(o, cfg) {
  const s = buildSteps(o).steps.find((x) => x.key === 'delivered');
  const when = s?.date ? day(s.date) : '';
  return build(o, cfg, {
    subject: `eCash Card order ${o.id}: delivered`,
    title: o.cards === 1 ? 'Your eCash Card was delivered.' : 'Your eCash Cards were delivered.',
    intro: [`The carrier says your parcel was delivered${when ? ` on ${when}` : ''}.`],
    rows: [['Order', o.id], ['Cards', String(o.cards)], ['Tracking number', o.shipment?.trackingNumber || '']],
    paras: ['If anything is missing or damaged, reply to this email and tell us.'],
  });
}

export const BUILDERS = { paid: paidEmail, shipped: shippedEmail, delivered: deliveredEmail };
