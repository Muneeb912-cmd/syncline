import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compareHlc, createHlcClock, decodeHlc, encodeHlc } from '@syncline/core';

const vectors = JSON.parse(readFileSync(new URL('../../../spec/vectors/hlc.json', import.meta.url), 'utf8'));

test('encodes and decodes the vector timestamps', () => {
  for (const v of vectors.encode) {
    assert.equal(encodeHlc(v), v.encoded);
    assert.deepEqual(decodeHlc(v.encoded), { physical: v.physical, counter: v.counter, node: v.node });
  }
});

test('rejects malformed timestamps', () => {
  for (const s of vectors.invalid) assert.equal(decodeHlc(s), null, s);
  assert.equal(decodeHlc(42), null);
  assert.throws(() => encodeHlc({ physical: 1e15, counter: 0, node: 'a' }), RangeError);
  assert.throws(() => encodeHlc({ physical: 1, counter: 100000, node: 'a' }), RangeError);
  assert.throws(() => encodeHlc({ physical: 1, counter: 0, node: '' }), RangeError);
});

test('string order is timestamp order', () => {
  const shuffled = [...vectors.sorted].reverse();
  assert.deepEqual(shuffled.sort(compareHlc), vectors.sorted);
});

for (const c of vectors.clocks) {
  test(`clock: ${c.name}`, () => {
    let wall = 0;
    const clock = createHlcClock({ node: c.node, wallClock: () => wall, last: c.last ?? null });
    for (const step of c.steps) {
      wall = step.wall;
      if ('now' in step) assert.equal(clock.now(), step.now);
      else {
        clock.receive(step.receive);
        assert.equal(clock.last(), step.last);
      }
    }
  });
}

test('now() is strictly increasing under a random wall clock', () => {
  let wall = 1_000_000;
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const clock = createHlcClock({ node: 'n', wallClock: () => wall });
  let prev = '';
  for (let i = 0; i < 5000; i++) {
    wall += Math.floor(rand() * 7) - 3; // jitters backwards and forwards
    if (rand() < 0.1) clock.receive(encodeHlc({ physical: wall + Math.floor(rand() * 50) - 25, counter: Math.floor(rand() * 10), node: 'x' }));
    const next = clock.now();
    assert.ok(next > prev, `${next} > ${prev}`);
    prev = next;
  }
});

test('ignores malformed remote timestamps', () => {
  const clock = createHlcClock({ node: 'n', wallClock: () => 5 });
  clock.receive('garbage');
  assert.equal(clock.last(), null);
});
