// A local stand-in for the Flash GraphQL API: USD invoices, their status, and the sat price.
// Used when the Flash TEST instance cannot make an invoice. Test control: POST /__mock/pay {"paymentRequest"}.
import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.MOCK_FLASH_PORT || 8792);
const SAT_PRICE = { base: 59823191406, offset: 12 }; // cents per sat, the TEST figure on 2026-12-02
const invoices = new Map();

// The data part of a BOLT11 invoice as far as its dates go: the timestamp, the expiry field (x), then
// random words where the signature and checksum sit. Enough for the service to read when it expires.
const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function dataPart(timestamp, expirySec) {
  const words = (n, len) => Array.from({ length: len }, (_, k) => Math.floor(n / 32 ** (len - 1 - k)) % 32);
  const all = [...words(timestamp, 7), 6, 0, 4, ...words(expirySec, 4), ...crypto.randomBytes(110).map((x) => x % 32)];
  return all.map((w) => BECH32[w]).join('');
}

function json(res, body) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');

  if (req.url === '/__mock/pay') {
    const inv = invoices.get(body.paymentRequest);
    if (!inv) return json(res, { ok: false });
    inv.status = 'PAID';
    return json(res, { ok: true });
  }

  const q = body.query || '';
  const i = body.variables?.i || {};
  if (q.includes('realtimePrice')) return json(res, { data: { realtimePrice: { btcSatPrice: SAT_PRICE } } });

  if (q.includes('lnUsdInvoiceCreate')) {
    const field = q.includes('OnBehalfOfRecipient') ? 'lnUsdInvoiceCreateOnBehalfOfRecipient' : 'lnUsdInvoiceCreate';
    if (field === 'lnUsdInvoiceCreate' && !req.headers['x-api-key']) return json(res, { errors: [{ message: 'Not authorized' }] });
    const cents = Number(i.amount);
    const sats = Math.ceil(cents / (SAT_PRICE.base / 10 ** SAT_PRICE.offset));
    const hash = crypto.randomBytes(32).toString('hex');
    // Flash's IBEX USD invoices live 60 seconds whatever is asked for. MOCK_INVOICE_MAX_SEC=60 copies that.
    const askedMs = Number(i.expiresIn || 15) * 60_000;
    const capMs = Number(process.env.MOCK_INVOICE_MAX_SEC || 0) * 1000;
    const lifeMs = capMs > 0 ? Math.min(askedMs, capMs) : askedMs;
    const pr = `lnbc${sats * 10}n1${dataPart(Math.floor(Date.now() / 1000), Math.round(lifeMs / 1000))}`;
    invoices.set(pr, { status: 'PENDING', expires: Date.now() + lifeMs });
    return json(res, { data: { [field]: { invoice: { paymentRequest: pr, paymentHash: hash, satoshis: sats }, errors: [] } } });
  }

  if (q.includes('lnInvoicePaymentStatus')) {
    const inv = invoices.get(i.paymentRequest);
    if (!inv) return json(res, { data: { lnInvoicePaymentStatus: { status: null, errors: [{ message: 'Invoice not found' }] } } });
    if (inv.status === 'PENDING' && Date.now() > inv.expires) inv.status = 'EXPIRED';
    return json(res, { data: { lnInvoicePaymentStatus: { status: inv.status, errors: [] } } });
  }

  json(res, { errors: [{ message: 'mock: unsupported query' }] });
});

server.listen(PORT, '127.0.0.1', () => console.log(`flash mock on http://127.0.0.1:${PORT}/graphql`));
