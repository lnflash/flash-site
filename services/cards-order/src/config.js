// All settings come from the environment. Nothing secret has a default.
// See .env.example for every name and what it means.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PARCEL_BANDS } from './pricing.js';
import { isDiscordWebhook } from './alert.js';
import { loadCatalog } from './designs.js';

// The catalog shipped with the service. DESIGNS_FILE names another one.
const DEFAULT_DESIGNS_FILE = fileURLToPath(new URL('../designs.json', import.meta.url));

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
// The setting `name` is a path to a file holding a key; a missing or unreadable file reads as ''.
function keyFile(name) {
  const file = str(name, '');
  if (!file) return '';
  const p = file.replace(/^~(?=\/)/, process.env.HOME || '~');
  try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; }
}
// A key may be given inline or as a path to a file holding it (for example ~/.config/shippo/test_key).
function secret(name) {
  const inline = str(name, '');
  if (inline) return inline;
  return keyFile(name + '_FILE');
}
function dollarsToCents(name, def) {
  const v = str(name, def);
  if (!/^\d+(\.\d{1,2})?$/.test(v)) throw new Error(`${name} must look like 12 or 12.50`);
  const [d, c = ''] = v.split('.');
  return Number(d) * 100 + Number((c + '00').slice(0, 2));
}

// Flash's production API is any flashapp.me host outside test.flashapp.me.
export function isProductionFlash(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  const flashHost = host === 'flashapp.me' || host.endsWith('.flashapp.me');
  return flashHost && !(host === 'test.flashapp.me' || host.endsWith('.test.flashapp.me'));
}

// "Name <a@b.c>" or "a@b.c" -> { name, email }, or null.
export function parseMailbox(s) {
  const m = String(s || '').trim().match(/^(?:"?([^"<>]*?)"?\s*<([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>|([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+))$/);
  if (!m) return null;
  return m[3] ? { email: m[3] } : { email: m[2], ...(m[1].trim() ? { name: m[1].trim() } : {}) };
}

// Shippo's documentation example (215 Clayton St, San Francisco 94117) and the fictional 555-01xx phone
// numbers. Live labels must carry the real return address.
export function isExampleShipFrom(a) {
  const street = String(a.street1 || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const digits = String(a.phone || '').replace(/\D/g, '');
  return /^215 clayton/.test(street) || (String(a.zip || '').startsWith('94117') && /clayton/.test(street)) || /55501\d\d$/.test(digits);
}

// True for an https URL on one of the given hosts (no other port).
export function isHttpsHost(url, hosts) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && hosts.includes(u.hostname.toLowerCase());
  } catch { return false; }
}

// Shippo's export exemptions (eel_pfc) for a label that needs no EEI filing.
export const EEL_PFC = ['NOEEI_30_37_a', 'NOEEI_30_37_h', 'NOEEI_30_37_f', 'NOEEI_30_36'];

// The catalog file, checked. CARD_PRICE_USD set the price before the catalog did and is no longer read; one
// that disagrees with the catalog is refused, at start and on a reload, so nobody believes a price is in
// force that is not (and a reload can never leave a service that will not start again).
function readCatalog(file) {
  const catalog = loadCatalog(file);
  const price = catalog.byId.get(catalog.defaultDesign).priceCents;
  if (str('CARD_PRICE_USD', '') && dollarsToCents('CARD_PRICE_USD', '') !== price) {
    throw new Error(`CARD_PRICE_USD (${str('CARD_PRICE_USD')}) is not the default design's price in ${file} (${(price / 100).toFixed(2)}). Prices now come from that file: remove CARD_PRICE_USD or make the two agree`);
  }
  return catalog;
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

    // The card designs on sale and their prices (designs.js). cardPriceCents, set below, is the default
    // design's price and follows the catalog when it is read again.
    designsFile: path.resolve(str('DESIGNS_FILE', DEFAULT_DESIGNS_FILE)),
    cardPriceIsPlaceholder: str('CARD_PRICE_IS_PLACEHOLDER', '1') === '1',
    minCards: int('MIN_CARDS', 1),
    maxCards: int('MAX_CARDS', 200),
    shippingBufferPct: int('SHIPPING_BUFFER_PCT', 10),
    quoteTtlSec: int('QUOTE_TTL_SEC', 15 * 60),
    invoiceExpiryMin: int('INVOICE_EXPIRY_MIN', 15),

    // PLACEHOLDER ship-from address (California) for test labels.
    shipFrom: {
      name: str('SHIP_FROM_NAME', 'Flash'),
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
      signer: str('CUSTOMS_SIGNER', 'Flash'),
      eelPfc: str('CUSTOMS_EEL_PFC', 'NOEEI_30_37_a'),
    },

    // Shippo address check when the buyer presses Pay. On in test; off by default in live (it is a paid call).
    addressValidation: str('ADDRESS_VALIDATION', mode === 'test' ? 'on' : 'off') === 'on',
    // Paid-call caps on top of the 20 a minute per IP: Shippo calls per IP per hour, and per UTC day for the
    // whole service (kept in DATA_DIR across restarts). At a cap the check is skipped and the order goes on.
    addressCheckPerIpHour: int('ADDRESS_CHECK_PER_IP_HOUR', 10),
    addressCheckDailyCap: int('ADDRESS_CHECK_DAILY_CAP', 100),
    // Suggestions while the buyer types the street (Photon, OpenStreetMap data, free, no key; "mock" answers
    // from a few canned results). Caps count real source calls only; at a cap the list is just empty.
    addressSuggest: {
      url: str('ADDRESS_SUGGEST_URL', 'https://photon.komoot.io/api/'),
      perIpHour: int('ADDRESS_SUGGEST_PER_IP_HOUR', 60),
      dailyCap: int('ADDRESS_SUGGEST_DAILY_CAP', 3000),
      timeoutMs: int('ADDRESS_SUGGEST_TIMEOUT_MS', 2500),
    },

    shippo: {
      apiUrl: str('SHIPPO_API_URL', 'https://api.goshippo.com').replace(/\/+$/, ''),
      apiKey: secret('SHIPPO_API_KEY'),
      timeoutMs: int('SHIPPO_TIMEOUT_MS', 12000),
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
      // Or name the payee: the service looks up that user's default USD wallet once (accountDefaultWallet).
      payeeUsername: str('FLASH_PAYEE_USERNAME', ''),
      timeoutMs: int('FLASH_TIMEOUT_MS', 10000),
    },

    mail: {
      transport: str('MAIL_TRANSPORT', 'outbox'), // outbox | sendgrid | mailgun
      to: str('ORDER_EMAIL_TO', 'card@getflash.io'),
      // MAIL_FROM; ORDER_EMAIL_FROM is the older name and still read.
      from: str('MAIL_FROM', str('ORDER_EMAIL_FROM', 'eCash Card <noreply@getflash.io>')),
      // Every email (the three to the buyer and the order email) asks replies to go here.
      replyTo: str('ORDER_EMAIL_REPLY_TO', 'card@getflash.io'),
      sendgridApiKey: secret('SENDGRID_API_KEY'),
      sendgridApiUrl: str('SENDGRID_API_URL', 'https://api.sendgrid.com').replace(/\/+$/, ''),
      mailgunDomain: str('MAILGUN_DOMAIN', ''),
      mailgunApiKey: secret('MAILGUN_API_KEY'),
      mailgunApiUrl: str('MAILGUN_API_URL', 'https://api.mailgun.net'),
    },
  };

  // Discord alert for each paid order (optional). DISCORD_WEBHOOK_URL_FILE names a file holding the webhook
  // address. The address itself is not enumerable, so no JSON dump or log of cfg can carry it.
  const webhook = keyFile('DISCORD_WEBHOOK_URL_FILE');
  const webhookOk = isDiscordWebhook(webhook);
  cfg.alert = { state: !webhook ? 'off' : webhookOk ? 'on' : 'off (DISCORD_WEBHOOK_URL_FILE does not hold a Discord webhook address)' };
  Object.defineProperty(cfg.alert, 'discordWebhookUrl', { value: webhookOk ? webhook : '', enumerable: false });

  // Sanity for both modes: a price of nothing, a card count the parcel table cannot pack, or a negative
  // buffer would quietly undercharge.
  cfg.catalog = readCatalog(cfg.designsFile);
  Object.defineProperty(cfg, 'cardPriceCents', { enumerable: true, get() { return this.catalog.byId.get(this.catalog.defaultDesign).priceCents; } });
  const maxPackable = PARCEL_BANDS.at(-1).maxCards;
  const whole = (n) => Number.isInteger(n);
  if (!whole(cfg.minCards) || !whole(cfg.maxCards) || cfg.minCards < 1 || cfg.maxCards < cfg.minCards || cfg.maxCards > maxPackable) {
    throw new Error(`MIN_CARDS and MAX_CARDS must be whole numbers with 1 <= MIN_CARDS <= MAX_CARDS <= ${maxPackable}`);
  }
  if (!whole(cfg.shippingBufferPct) || cfg.shippingBufferPct < 0) throw new Error('SHIPPING_BUFFER_PCT must be a whole number, 0 or more');
  if (!whole(cfg.quoteTtlSec) || cfg.quoteTtlSec < 60) throw new Error('QUOTE_TTL_SEC must be a whole number, 60 or more');
  if (!whole(cfg.invoiceExpiryMin) || cfg.invoiceExpiryMin < 1) throw new Error('INVOICE_EXPIRY_MIN must be a whole number, 1 or more');
  if (!whole(cfg.addressCheckPerIpHour) || cfg.addressCheckPerIpHour < 0) throw new Error('ADDRESS_CHECK_PER_IP_HOUR must be a whole number, 0 or more');
  if (!whole(cfg.addressCheckDailyCap) || cfg.addressCheckDailyCap < 0) throw new Error('ADDRESS_CHECK_DAILY_CAP must be a whole number, 0 or more');
  for (const [k, n] of [['PER_IP_HOUR', cfg.addressSuggest.perIpHour], ['DAILY_CAP', cfg.addressSuggest.dailyCap], ['TIMEOUT_MS', cfg.addressSuggest.timeoutMs]]) {
    if (!whole(n) || n < 0) throw new Error(`ADDRESS_SUGGEST_${k} must be a whole number, 0 or more`);
  }
  if (cfg.addressSuggest.url !== 'mock' && !/^https?:\/\/[^\s]+$/.test(cfg.addressSuggest.url)) throw new Error('ADDRESS_SUGGEST_URL must be an http(s) URL or mock');
  if (!['outbox', 'sendgrid', 'mailgun'].includes(cfg.mail.transport)) throw new Error('MAIL_TRANSPORT must be outbox, sendgrid or mailgun');
  if (!parseMailbox(cfg.mail.from)) throw new Error('MAIL_FROM must look like noreply@getflash.io or Name <noreply@getflash.io>');
  if (!parseMailbox(cfg.mail.to)) throw new Error('ORDER_EMAIL_TO must look like card@getflash.io or Name <card@getflash.io>');
  if (cfg.mail.replyTo && !parseMailbox(cfg.mail.replyTo)) throw new Error('ORDER_EMAIL_REPLY_TO must look like card@getflash.io or Name <card@getflash.io>');
  // In either mode: SendGrid with no key would fail on every email, so it fails at start instead.
  if (cfg.mail.transport === 'sendgrid' && !cfg.mail.sendgridApiKey) throw new Error('MAIL_TRANSPORT=sendgrid needs SENDGRID_API_KEY_FILE (a readable file holding the key)');
  // US export filing: the exemption must be one Shippo knows, and NOEEI 30.37(a) only covers a line of
  // $2,500 or less, so the largest order's customs value must stay within that while it is the exemption in use.
  if (!EEL_PFC.includes(cfg.customs.eelPfc)) throw new Error(`CUSTOMS_EEL_PFC must be one of ${EEL_PFC.join(', ')}`);
  if (cfg.customs.eelPfc === 'NOEEI_30_37_a' && cfg.maxCards * cfg.customs.valuePerCardCents > 250_000) {
    throw new Error('CUSTOMS_VALUE_PER_CARD_USD x MAX_CARDS is over $2,500, which NOEEI_30_37_a does not cover: lower MAX_CARDS or file EEI (CUSTOMS_EEL_PFC=AES_ITN is not supported here)');
  }

  if (cfg.mode === 'live') {
    const missing = [];
    if (!/^https:\/\//.test(cfg.flash.apiUrl) || !isProductionFlash(cfg.flash.apiUrl)) missing.push('FLASH_API_URL (the Flash PROD API, https://api.flashapp.me/graphql)');
    if (!/^https:\/\//.test(cfg.publicBaseUrl)) missing.push('PUBLIC_BASE_URL (https)');
    if (!str('DATA_DIR', '')) missing.push('DATA_DIR (set explicitly, outside the web root)');
    if (cfg.mail.transport === 'mailgun' && (!cfg.mail.mailgunDomain || !cfg.mail.mailgunApiKey)) missing.push('MAILGUN_DOMAIN and MAILGUN_API_KEY');
    if (cfg.mail.transport === 'sendgrid' && !cfg.mail.sendgridApiKey.startsWith('SG.')) missing.push('SENDGRID_API_KEY_FILE (a file holding an SG. key)');
    // The paid and keyed services must be the real ones: a URL left over from a mock or the test setup would
    // send a live key elsewhere, or "buy" postage and "send" email that never happen.
    if (!isHttpsHost(cfg.shippo.apiUrl, ['api.goshippo.com'])) missing.push('SHIPPO_API_URL (https://api.goshippo.com, or leave it unset)');
    if (cfg.mail.transport === 'sendgrid' && !isHttpsHost(cfg.mail.sendgridApiUrl, ['api.sendgrid.com', 'api.eu.sendgrid.com'])) missing.push('SENDGRID_API_URL (https://api.sendgrid.com, or leave it unset)');
    if (cfg.mail.transport === 'mailgun' && !isHttpsHost(cfg.mail.mailgunApiUrl, ['api.mailgun.net', 'api.eu.mailgun.net'])) missing.push('MAILGUN_API_URL (https://api.mailgun.net or https://api.eu.mailgun.net)');
    if (!cfg.shippo.apiKey || cfg.shippo.apiKey.startsWith('shippo_test_')) missing.push('SHIPPO_API_KEY (live key)');
    if (!cfg.flash.walletId && !cfg.flash.payeeUsername) missing.push('FLASH_WALLET_ID or FLASH_PAYEE_USERNAME');
    // A wallet id wins over the username, so one left over from the test setup would quietly take the payment.
    if (cfg.flash.walletId && cfg.flash.payeeUsername) missing.push('FLASH_WALLET_ID or FLASH_PAYEE_USERNAME, not both');
    if (/test\.flashapp\.me/.test(cfg.flash.apiUrl)) missing.push('FLASH_API_URL (not the TEST instance)');
    if (cfg.adminToken.length < 32) missing.push('ADMIN_TOKEN (32 characters or more, e.g. openssl rand -hex 32)');
    if (!cfg.shippo.webhookHmacSecret && !cfg.shippo.webhookToken) missing.push('SHIPPO_WEBHOOK_HMAC_SECRET or SHIPPO_WEBHOOK_TOKEN');
    if (cfg.cardPriceIsPlaceholder) missing.push('CARD_PRICE_IS_PLACEHOLDER=0 (once the prices in designs.json are the real ones)');
    const unsetShipFrom = ['SHIP_FROM_STREET1', 'SHIP_FROM_CITY', 'SHIP_FROM_STATE', 'SHIP_FROM_ZIP', 'SHIP_FROM_PHONE'].filter((k) => !str(k, ''));
    if (cfg.shipFromIsPlaceholder || unsetShipFrom.length) missing.push(`SHIP_FROM_* (set ${unsetShipFrom.join(', ') || 'all'} explicitly, and SHIP_FROM_IS_PLACEHOLDER=0)`);
    if (isExampleShipFrom(cfg.shipFrom)) missing.push("SHIP_FROM_* (your own address, not Shippo's San Francisco example or a 555-01xx phone)");
    if (cfg.mail.transport !== 'sendgrid' && cfg.mail.transport !== 'mailgun') missing.push('MAIL_TRANSPORT=sendgrid');
    if (!/^https:\/\//.test(cfg.addressSuggest.url)) missing.push('ADDRESS_SUGGEST_URL (https, not mock; or leave it unset)');
    if (webhook && !webhookOk) missing.push('DISCORD_WEBHOOK_URL_FILE (a file holding one https://discord.com/api/webhooks/ address, or leave it unset)');
    if (missing.length) throw new Error('Live mode needs: ' + missing.join(', '));
  }
  if (cfg.mode === 'test' && cfg.shippo.apiKey.startsWith('shippo_live_')) {
    throw new Error('Test mode refuses a live Shippo key');
  }
  // Test mode can mark orders paid by hand (simulate-paid), so it must never make real invoices.
  if (cfg.mode === 'test' && isProductionFlash(cfg.flash.apiUrl)) {
    throw new Error('Test mode refuses the production Flash API; use the TEST instance or a local mock');
  }
  return cfg;
}

// Read the catalog again (SIGHUP). A bad file throws and changes nothing.
export function reloadCatalog(cfg) {
  cfg.catalog = readCatalog(cfg.designsFile);
  return cfg.catalog;
}
