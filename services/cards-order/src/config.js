// All settings come from the environment. Nothing secret has a default.
// See .env.example for every name and what it means.
import fs from 'node:fs';
import path from 'node:path';

function str(name, def = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? def : v;
}
function int(name, def) {
  const v = str(name, '');
  if (v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}
// A key may be given inline or as a path to a file holding it (for example ~/.config/shippo/test_key).
function secret(name) {
  const inline = str(name, '');
  if (inline) return inline;
  const file = str(name + '_FILE', '');
  if (!file) return '';
  const p = file.replace(/^~(?=\/)/, process.env.HOME || '~');
  try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; }
}
function dollarsToCents(name, def) {
  const v = str(name, def);
  if (!/^\d+(\.\d{1,2})?$/.test(v)) throw new Error(`${name} must look like 12 or 12.50`);
  const [d, c = ''] = v.split('.');
  return Number(d) * 100 + Number((c + '00').slice(0, 2));
}

export function loadConfig() {
  const mode = str('MODE', 'test');
  if (mode !== 'test' && mode !== 'live') throw new Error('MODE must be test or live');
  const cfg = {
    mode,
    port: int('PORT', 8787),
    host: str('HOST', '127.0.0.1'),
    trustProxy: str('TRUST_PROXY', '0') === '1',
    dataDir: path.resolve(str('DATA_DIR', './data')),
    publicBaseUrl: str('PUBLIC_BASE_URL', 'http://localhost:8080'),
    adminToken: secret('ADMIN_TOKEN'),

    // PLACEHOLDER until the owner sets the real price per card.
    cardPriceCents: dollarsToCents('CARD_PRICE_USD', '5.00'),
    cardPriceIsPlaceholder: str('CARD_PRICE_IS_PLACEHOLDER', '1') === '1',
    minCards: int('MIN_CARDS', 1),
    maxCards: int('MAX_CARDS', 200),
    shippingBufferPct: int('SHIPPING_BUFFER_PCT', 10),
    quoteTtlSec: int('QUOTE_TTL_SEC', 15 * 60),
    invoiceExpiryMin: int('INVOICE_EXPIRY_MIN', 15),

    // PLACEHOLDER ship-from address (California) for test labels.
    shipFrom: {
      name: str('SHIP_FROM_NAME', 'Flash Cards'),
      company: str('SHIP_FROM_COMPANY', 'Flash'),
      street1: str('SHIP_FROM_STREET1', '215 Clayton St'),
      street2: str('SHIP_FROM_STREET2', ''),
      city: str('SHIP_FROM_CITY', 'San Francisco'),
      state: str('SHIP_FROM_STATE', 'CA'),
      zip: str('SHIP_FROM_ZIP', '94117'),
      country: 'US',
      phone: str('SHIP_FROM_PHONE', '+1 415 555 0100'),
      email: str('SHIP_FROM_EMAIL', 'card@getflash.io'),
    },
    shipFromIsPlaceholder: str('SHIP_FROM_IS_PLACEHOLDER', '1') === '1',
    // Customs, for labels leaving the US. PLACEHOLDERS for the owner to confirm.
    customs: {
      description: str('CUSTOMS_DESCRIPTION', 'Plastic NFC payment cards'),
      hsCode: str('CUSTOMS_HS_CODE', '852352'),
      valuePerCardCents: dollarsToCents('CUSTOMS_VALUE_PER_CARD_USD', '1.00'),
      signer: str('CUSTOMS_SIGNER', 'Flash Cards'),
    },

    shippo: {
      apiUrl: str('SHIPPO_API_URL', 'https://api.goshippo.com').replace(/\/+$/, ''),
      apiKey: secret('SHIPPO_API_KEY'),
      timeoutMs: int('SHIPPO_TIMEOUT_MS', 8000),
      labelFileType: str('SHIPPO_LABEL_FILE_TYPE', 'PDF_4x6'),
      // Webhook checks: HMAC (Shippo-Auth-Signature) when a secret is set, else a token in the URL.
      webhookHmacSecret: secret('SHIPPO_WEBHOOK_HMAC_SECRET'),
      webhookToken: secret('SHIPPO_WEBHOOK_TOKEN'),
      webhookToleranceSec: int('SHIPPO_WEBHOOK_TOLERANCE_SEC', 300),
    },

    flash: {
      apiUrl: str('FLASH_API_URL', 'https://api.test.flashapp.me/graphql'),
      apiKey: secret('FLASH_API_KEY'),
      walletId: str('FLASH_WALLET_ID', ''),
      timeoutMs: int('FLASH_TIMEOUT_MS', 10000),
    },

    mail: {
      transport: str('MAIL_TRANSPORT', 'outbox'), // outbox | mailgun
      to: str('ORDER_EMAIL_TO', 'card@getflash.io'),
      from: str('ORDER_EMAIL_FROM', 'Flashcard orders <orders@mg.getflash.io>'),
      mailgunDomain: str('MAILGUN_DOMAIN', ''),
      mailgunApiKey: secret('MAILGUN_API_KEY'),
      mailgunApiUrl: str('MAILGUN_API_URL', 'https://api.mailgun.net'),
    },
  };

  if (cfg.mode === 'live') {
    const missing = [];
    if (!cfg.shippo.apiKey || cfg.shippo.apiKey.startsWith('shippo_test_')) missing.push('SHIPPO_API_KEY (live key)');
    if (!cfg.flash.walletId) missing.push('FLASH_WALLET_ID');
    if (/test\.flashapp\.me/.test(cfg.flash.apiUrl)) missing.push('FLASH_API_URL (not the TEST instance)');
    if (!cfg.adminToken) missing.push('ADMIN_TOKEN');
    if (!cfg.shippo.webhookHmacSecret && !cfg.shippo.webhookToken) missing.push('SHIPPO_WEBHOOK_HMAC_SECRET or SHIPPO_WEBHOOK_TOKEN');
    if (cfg.cardPriceIsPlaceholder) missing.push('CARD_PRICE_USD (and CARD_PRICE_IS_PLACEHOLDER=0)');
    if (cfg.shipFromIsPlaceholder) missing.push('SHIP_FROM_* (and SHIP_FROM_IS_PLACEHOLDER=0)');
    if (cfg.mail.transport !== 'mailgun') missing.push('MAIL_TRANSPORT=mailgun');
    if (missing.length) throw new Error('Live mode needs: ' + missing.join(', '));
  }
  if (cfg.mode === 'test' && cfg.shippo.apiKey.startsWith('shippo_live_')) {
    throw new Error('Test mode refuses a live Shippo key');
  }
  return cfg;
}
