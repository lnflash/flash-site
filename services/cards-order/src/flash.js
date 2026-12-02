// Flash GraphQL client: Lightning invoices in USD, their payment status, and the sat price.
// With FLASH_API_KEY set it calls lnUsdInvoiceCreate as that account (X-API-KEY, scope write_wallet).
// Without a key it calls lnUsdInvoiceCreateOnBehalfOfRecipient, which needs only the wallet id.

export class FlashError extends Error {}

export function createFlash(cfg) {
  const { apiUrl, apiKey, walletId, timeoutMs } = cfg.flash;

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

  return {
    configured: Boolean(walletId),

    async createInvoice({ amountCents, memo, expiresInMin }) {
      if (!walletId) throw new FlashError('FLASH_WALLET_ID is not set');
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
      return payload.invoice;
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
