// A short Discord message to the owner's phone when an order is paid. Optional: no webhook address, no alert.
// The address is a secret (whoever holds it can post to the channel), so it is never logged and never part of
// an error, the config dump or a health answer. The message names the order, never the buyer.
// Every failure is swallowed: an alert can never change an order, a page or an email.
import { countryName } from './countries.js';
import { formatUsd } from './pricing.js';

const HOSTS = ['discord.com', 'discordapp.com'];
const PATH = '/api/webhooks/';

// True only for https://discord.com/api/webhooks/... or https://discordapp.com/api/webhooks/...
export function isDiscordWebhook(url) {
  const s = String(url || '');
  if (/\s/.test(s) || !HOSTS.some((h) => s.startsWith(`https://${h}${PATH}`))) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && HOSTS.includes(u.hostname)
      && u.pathname.startsWith(PATH) && u.pathname.length > PATH.length;
  } catch { return false; }
}

const plain = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// Order id, card count, country, shipping service and total. No name, email, organisation or street.
export function alertText(o, mode) {
  const n = o.cards;
  return `${mode === 'test' ? '[TEST] ' : ''}eCash Card order paid: ${plain(o.id, 40)}, ${n} ${n === 1 ? 'card' : 'cards'}`
    + ` to ${countryName(o.address.country)}, ${plain(o.rate.service, 80)}, ${formatUsd(o.totals.totalCents)} total`;
}

export function createAlerter({ cfg, fetch: fetchFn = globalThis.fetch, log = () => {}, timeoutMs = 3000, retryDelayMs = 2000 }) {
  const url = cfg.alert?.discordWebhookUrl || '';
  const enabled = isDiscordWebhook(url);

  // At most one retry, and only when Discord surely did not take the message (no connection, 429, 5xx).
  // A timeout is not retried: the first post may still land, and two buzzes for one order would mislead.
  async function send(o) {
    const body = JSON.stringify({ content: alertText(o, cfg.mode), allowed_mentions: { parse: [] } });
    for (let attempt = 1; ; attempt++) {
      let why;
      let again = false;
      try {
        const res = await fetchFn(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body, redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) return true;
        why = `status ${res.status}`;
        again = res.status === 429 || res.status >= 500;
      } catch (e) {
        const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        why = timeout ? 'timeout' : 'network error'; // never e.message: it could carry the address
        again = !timeout;
      }
      if (!again || attempt >= 2) {
        log('paid alert failed', { id: o.id, error: why });
        return false;
      }
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }

  return {
    enabled,
    // Called once from the paid handling and not awaited there. Never throws, never rejects.
    orderPaid(o) {
      if (!enabled) return Promise.resolve(false);
      try { return send(o).catch(() => false); } catch { return Promise.resolve(false); }
    },
  };
}
