// Flash GraphQL client: Lightning invoices in USD, their payment status, and the sat price.
// With FLASH_API_KEY set it calls lnUsdInvoiceCreate as that account (X-API-KEY, scope write_wallet).
// Without a key it calls lnUsdInvoiceCreateOnBehalfOfRecipient, which needs only the wallet id
// (FLASH_WALLET_ID, or FLASH_PAYEE_USERNAME looked up once).

export class FlashError extends Error {}

// Sats from a BOLT11 amount (lnbc<amount><multiplier>1...). Flash leaves satoshis empty on USD invoices.
export function bolt11Sats(pr) {
  const m = /^ln(?:bc|tb|bcrt|tbs)(\d+)([munp]?)1/i.exec(String(pr || ''));
  if (!m) return null;
  const btc = { '': 1, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12 }[m[2].toLowerCase()];
  const sats = Number(m[1]) * btc * 1e8;
  return Number.isFinite(sats) ? Math.ceil(Math.round(sats * 1000) / 1000) : null;
}

// When a BOLT11 invoice really stops being payable: its own timestamp plus its expiry field (tag x; 3600
// seconds when absent). Flash's IBEX USD invoices live 60 seconds whatever expiry is asked for, so the
// order page must count down to this and not to the time we asked for. Null when the string cannot be read.
const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
export function bolt11ExpiresAt(pr) {
  const s = String(pr || '').toLowerCase();
  const sep = s.lastIndexOf('1');
  if (!/^ln(?:bc|tb|bcrt|tbs)/.test(s) || sep < 4) return null;
  const words = [];
  for (const ch of s.slice(sep + 1)) {
    const v = BECH32.indexOf(ch);
    if (v < 0) return null;
    words.push(v);
  }
  // 7 words of timestamp, then tagged fields, then 104 words of signature and 6 of checksum.
  const end = words.length - 110;
  if (end < 7) return null;
  const num = (from, to) => words.slice(from, to).reduce((n, w) => n * 32 + w, 0);
  const timestamp = num(0, 7);
  let expiry = 3600;
  for (let i = 7; i + 3 <= end;) {
    const tag = words[i];
    const len = words[i + 1] * 32 + words[i + 2];
    if (i + 3 + len > end) return null;
    if (tag === 6) {
      if (len > 10) return null; // more than 50 bits is not a real expiry
      expiry = num(i + 3, i + 3 + len);
    }
    i += 3 + len;
  }
  const ms = (timestamp + expiry) * 1000;
  return Number.isSafeInteger(ms) && timestamp > 0 ? new Date(ms) : null;
}

export function createFlash(cfg) {
  const { apiUrl, apiKey, payeeUsername, timeoutMs } = cfg.flash;
  let walletId = cfg.flash.walletId;

  async function gql(query, variables, auth) {
    const headers = { 'Content-Type': 'application/json' };
    if (auth && apiKey) headers['X-API-KEY'] = apiKey;
    let res;
    try {
      res = await fetch(apiUrl, { method: 'POST', headers, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new FlashError(`Flash unreachable: ${e.name}`);
    }
    let json;
    try { json = await res.json(); } catch { throw new FlashError(`Flash answered HTTP ${res.status} without JSON`); }
    if (json.errors?.length) throw new FlashError(`Flash: ${json.errors[0].message}`);
    return json.data;
  }

  let priceCache = null;

  // The payee's default USD wallet, looked up once by username when no wallet id is configured.
  async function payeeWallet() {
    if (walletId) return walletId;
    if (!payeeUsername) throw new FlashError('Set FLASH_WALLET_ID or FLASH_PAYEE_USERNAME');
    const d = await gql('query($u: Username!) { accountDefaultWallet(username: $u, walletCurrency: USD) { id walletCurrency } }', { u: payeeUsername });
    const w = d.accountDefaultWallet;
    if (!w?.id || w.walletCurrency !== 'USD') throw new FlashError(`Flash user ${payeeUsername} has no USD wallet`);
    walletId = w.id;
    return walletId;
  }

  return {
    configured: Boolean(walletId || payeeUsername),
    payeeWallet,

    async createInvoice({ amountCents, memo, expiresInMin }) {
      await payeeWallet();
      const fields = 'invoice { paymentRequest paymentHash satoshis } errors { message code }';
      let payload;
      if (apiKey) {
        const d = await gql(`mutation($i: LnUsdInvoiceCreateInput!) { lnUsdInvoiceCreate(input: $i) { ${fields} } }`,
          { i: { walletId, amount: String(amountCents), memo, expiresIn: String(expiresInMin) } }, true);
        payload = d.lnUsdInvoiceCreate;
      } else {
        const d = await gql(`mutation($i: LnUsdInvoiceCreateOnBehalfOfRecipientInput!) { lnUsdInvoiceCreateOnBehalfOfRecipient(input: $i) { ${fields} } }`,
          { i: { recipientWalletId: walletId, amount: String(amountCents), memo, expiresIn: String(expiresInMin) } });
        payload = d.lnUsdInvoiceCreateOnBehalfOfRecipient;
      }
      if (payload?.errors?.length) throw new FlashError(`Flash: ${payload.errors[0].message}`);
      if (!payload?.invoice?.paymentRequest) throw new FlashError('Flash returned no invoice');
      const inv = payload.invoice;
      return { ...inv, satoshis: inv.satoshis ?? bolt11Sats(inv.paymentRequest), expiresAt: bolt11ExpiresAt(inv.paymentRequest) };
    },

    // PENDING, PAID or EXPIRED.
    async paymentStatus(paymentRequest) {
      const d = await gql('query($i: LnInvoicePaymentStatusInput!) { lnInvoicePaymentStatus(input: $i) { status errors { message } } }',
        { i: { paymentRequest } });
      const p = d.lnInvoicePaymentStatus;
      if (p?.errors?.length) throw new FlashError(`Flash: ${p.errors[0].message}`);
      return p.status;
    },

    // Price of one sat in cents, cached for a minute. Null when Flash cannot be reached.
    async satPrice() {
      if (priceCache && Date.now() - priceCache.at < 60_000) return priceCache.value;
      try {
        const d = await gql('{ realtimePrice(currency: "USD") { btcSatPrice { base offset } } }', {});
        priceCache = { at: Date.now(), value: d.realtimePrice.btcSatPrice };
        return priceCache.value;
      } catch {
        return priceCache?.value || null;
      }
    },
  };
}
