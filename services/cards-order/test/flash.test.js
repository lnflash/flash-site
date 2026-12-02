import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bolt11Sats } from '../src/flash.js';

test('sats from a BOLT11 amount', () => {
  assert.equal(bolt11Sats('lnbc2688140n1pabc'), 268814);
  assert.equal(bolt11Sats('lnbc25u1pabc'), 2500);
  assert.equal(bolt11Sats('lnbc1m1pabc'), 100000);
  assert.equal(bolt11Sats('lnbc10p1pabc'), 1); // 0.001 sat rounds up to 1
  assert.equal(bolt11Sats('lntbs500n1pabc'), 50);
  assert.equal(bolt11Sats('lnbc1pabc'), null); // no amount
  assert.equal(bolt11Sats('garbage'), null);
});
