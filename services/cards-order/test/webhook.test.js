import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSignatureHeader, signBody, verifyShippoWebhook } from '../src/webhook.js';

const secret = 'whsec_test_123';
const body = JSON.stringify({ event: 'track_updated', data: { tracking_number: 'X1' } });
const now = 1_800_000_000_000;
const t = String(now / 1000);
const good = { 'shippo-auth-signature': `t=${t},v1=${signBody(secret, t, body)}` };

test('parses the signature header', () => {
  assert.deepEqual(parseSignatureHeader('t=1688493073,v1=abc'), { t: '1688493073', v1: 'abc' });
  assert.deepEqual(parseSignatureHeader(''), { t: undefined, v1: undefined });
});

test('HMAC: a good signature passes', () => {
  assert.deepEqual(verifyShippoWebhook({ hmacSecret: secret, now }, { headers: good, rawBody: body }), { ok: true, method: 'hmac' });
});

test('HMAC: a changed body fails', () => {
  const r = verifyShippoWebhook({ hmacSecret: secret, now }, { headers: good, rawBody: body.replace('X1', 'X2') });
  assert.equal(r.ok, false);
});

test('HMAC: wrong secret, missing header, stale or odd timestamps fail', () => {
  assert.equal(verifyShippoWebhook({ hmacSecret: 'other', now }, { headers: good, rawBody: body }).ok, false);
  assert.equal(verifyShippoWebhook({ hmacSecret: secret, now }, { headers: {}, rawBody: body }).reason, 'missing signature');
  assert.equal(verifyShippoWebhook({ hmacSecret: secret, now: now + 301_000 }, { headers: good, rawBody: body }).reason, 'stale timestamp');
  const odd = { 'shippo-auth-signature': `t=abc,v1=${signBody(secret, 'abc', body)}` };
  assert.equal(verifyShippoWebhook({ hmacSecret: secret, now }, { headers: odd, rawBody: body }).ok, false);
  const short = { 'shippo-auth-signature': `t=${t},v1=abc` };
  assert.equal(verifyShippoWebhook({ hmacSecret: secret, now }, { headers: short, rawBody: body }).ok, false);
});

test('HMAC wins over a token when both are set', () => {
  assert.equal(verifyShippoWebhook({ hmacSecret: secret, token: 'tok', now }, { headers: {}, rawBody: body, queryToken: 'tok' }).ok, false);
});

test('token: exact match only', () => {
  assert.deepEqual(verifyShippoWebhook({ token: 'tok-long-random' }, { headers: {}, rawBody: body, queryToken: 'tok-long-random' }), { ok: true, method: 'token' });
  assert.equal(verifyShippoWebhook({ token: 'tok-long-random' }, { headers: {}, rawBody: body, queryToken: 'tok-long-randoM' }).ok, false);
  assert.equal(verifyShippoWebhook({ token: 'tok-long-random' }, { headers: {}, rawBody: body, queryToken: null }).ok, false);
});

test('nothing configured refuses everything', () => {
  assert.equal(verifyShippoWebhook({}, { headers: good, rawBody: body, queryToken: 'x' }).ok, false);
});
