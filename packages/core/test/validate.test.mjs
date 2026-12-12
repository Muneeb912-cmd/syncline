import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFields, compareVersion, isCollectionName, isVersion, jsonEqual, nextVersion } from '@syncline/core';

test('accepts JSON fields', () => {
  assert.equal(checkFields({ a: 1, b: 'x', c: null, d: [1, { e: true }] }), null);
  assert.equal(checkFields({}), null);
});

test('rejects what the spec forbids', () => {
  assert.match(checkFields({ id: 1 }), /id/);
  assert.match(checkFields({ $x: 1 }), /reserved/);
  assert.match(checkFields({ '': 1 }), /1-128/);
  assert.match(checkFields({ ['k'.repeat(129)]: 1 }), /1-128/);
  assert.match(checkFields({ a: undefined }), /not a JSON value/);
  assert.match(checkFields({ a: () => 1 }), /not a JSON value/);
  assert.match(checkFields({ a: new Date() }), /not a JSON value/);
  assert.match(checkFields({ a: NaN }), /finite/);
  assert.match(checkFields([]), /plain object/);
  assert.match(checkFields(null), /plain object/);
  let deep = 1;
  for (let i = 0; i < 40; i++) deep = [deep];
  assert.match(checkFields({ a: deep }), /deeper/);
  assert.match(checkFields({ a: 'x'.repeat(256 * 1024) }), /larger/);
});

test('collection names', () => {
  for (const ok of ['todos', 'Todo_2', 'a-b']) assert.ok(isCollectionName(ok), ok);
  for (const bad of ['', '2x', '_x', 'a b', 'x'.repeat(65), 3]) assert.ok(!isCollectionName(bad), String(bad));
});

test('versions compare as integers without BigInt', () => {
  assert.ok(isVersion('0') && isVersion('1902') && isVersion('90071992547409930'));
  assert.ok(!isVersion('01') && !isVersion('-1') && !isVersion('1.5') && !isVersion(5));
  assert.equal(compareVersion('9', '10'), -1);
  assert.equal(compareVersion('10', '9'), 1);
  assert.equal(compareVersion('42', '42'), 0);
  assert.equal(compareVersion(null, '0'), -1);
  assert.equal(compareVersion('0', null), 1);
  assert.equal(compareVersion(null, null), 0);
  assert.equal(nextVersion('0'), '1');
  assert.equal(nextVersion('199'), '200');
  assert.equal(nextVersion('9007199254740999'), '9007199254741000');
});

test('jsonEqual ignores key order', () => {
  assert.ok(jsonEqual({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 }));
  assert.ok(!jsonEqual({ a: 1 }, { a: 1, b: undefined }));
  assert.ok(!jsonEqual([1, 2], [2, 1]));
  assert.ok(!jsonEqual({ a: [] }, { a: {} }));
});
