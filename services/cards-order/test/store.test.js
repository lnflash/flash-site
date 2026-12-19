// Order ids as a public link carries them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOrderId, newOrderId, orderIdFrom } from '../src/store.js';

test('an order number retyped in capitals folds to its stored id', () => {
  const id = newOrderId();
  assert.ok(isOrderId(id));
  assert.equal(orderIdFrom(id), id);
  assert.equal(orderIdFrom(id.toUpperCase()), id);
  assert.equal(orderIdFrom(` ${id.toUpperCase()} `), id);
});

test('what is not an order id stays refused', () => {
  for (const bad of ['', undefined, null, 'abc', '../../etc/passwd', 'a'.repeat(15), 'a'.repeat(17), 'aaaaaaaaaaaaaaa1', 'AAAAAAAAAAAAAAAO', 'aaaaaaaa%2faaaaaaa', 'aaaaaaaaaaaaaaa\u212A']) {
    assert.equal(orderIdFrom(bad), '', String(bad));
  }
});
