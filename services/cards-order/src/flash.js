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
      return { ...inv, satoshis: inv.satoshis ?? bolt11Sats(inv.paymentRequest) };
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
