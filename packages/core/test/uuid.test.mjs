import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uuidv7 } from '@syncline/core';

const bytes = (fill) => () => new Uint8Array(16).fill(fill);

test('lays out timestamp, version and variant per RFC 9562', () => {
  const id = uuidv7(0x0193b47e5b00, bytes(0xff));
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(id.slice(0, 13), '0193b47e-5b00');
  assert.equal(id, '0193b47e-5b00-7fff-bfff-ffffffffffff');
  assert.equal(uuidv7(0, bytes(0)), '00000000-0000-7000-8000-000000000000');
});

test('ids sort by creation time', () => {
  let n = 0;
  const random = () => new Uint8Array(16).map(() => (n = (n * 31 + 7) & 0xff));
  const ids = [1, 2, 3, 1000, 2 ** 40].map((ms) => uuidv7(ms, random));
  assert.deepEqual([...ids].sort(), ids);
});

test('fails loudly on a short random source', () => {
  assert.throws(() => uuidv7(1, () => new Uint8Array(4)), /fewer than 16 bytes/);
});
