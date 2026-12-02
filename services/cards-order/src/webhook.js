// Is a Shippo webhook genuine?
// 1. HMAC (preferred): header Shippo-Auth-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">.
//    Shippo issues the secret on request (docs: tracking/webhooksecurity).
// 2. Otherwise a long random token in the webhook URL (?token=...), set when the webhook is added in Shippo.
// Either way the handler then re-reads the track from Shippo's API, so a forged body changes nothing by itself.
import crypto from 'node:crypto';

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function parseSignatureHeader(header) {
  const out = {};
  for (const part of String(header || '').split(',')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return { t: out.t, v1: out.v1 };
}

export function signBody(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

// Returns { ok: true, method } or { ok: false, reason }.
export function verifyShippoWebhook({ hmacSecret, token, toleranceSec = 300, now = Date.now() }, { headers, rawBody, queryToken }) {
  if (hmacSecret) {
    const { t, v1 } = parseSignatureHeader(headers['shippo-auth-signature']);
    if (!t || !v1) return { ok: false, reason: 'missing signature' };
    if (!/^\d+$/.test(t)) return { ok: false, reason: 'bad timestamp' };
    if (Math.abs(now / 1000 - Number(t)) > toleranceSec) return { ok: false, reason: 'stale timestamp' };
    if (!/^[0-9a-f]{64}$/i.test(v1)) return { ok: false, reason: 'bad signature' };
    if (!safeEqual(signBody(hmacSecret, t, rawBody), v1.toLowerCase())) return { ok: false, reason: 'bad signature' };
    return { ok: true, method: 'hmac' };
  }
  if (token) {
    if (!queryToken || !safeEqual(queryToken, token)) return { ok: false, reason: 'bad token' };
    return { ok: true, method: 'token' };
  }
  return { ok: false, reason: 'webhook checks are not configured' };
}
