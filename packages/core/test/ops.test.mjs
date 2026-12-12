import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyOp, compact } from '@syncline/core';

const vectors = JSON.parse(readFileSync(new URL('../../../spec/vectors/compaction.json', import.meta.url), 'utf8'));

const op = (o, n) => ({ opId: `op-${n}`, clientId: 'c', seq: n, collection: 't', recordId: 'r', hlc: `00000000000000${n}:00000:c`, baseVersion: null, ...o });

for (const v of vectors.cases) {
  test(`compaction: ${v.name}`, () => {
    const pending = op(v.pending, 1);
    const next = op({ ...v.next, baseVersion: 'ignored' }, 2);
    const result = compact(pending, next, v.onlyOp);
    assert.equal(result.action, v.expect.action);
    if (v.expect.op) {
      const merged = result.op;
      assert.equal(merged.opId, 'op-1', 'keeps the pending opId');
      assert.equal(merged.seq, 1, 'keeps the pending seq');
      assert.equal(merged.hlc, next.hlc, 'takes the new timestamp');
      assert.equal(merged.kind, v.expect.op.kind);
      assert.equal(merged.baseVersion, v.expect.op.baseVersion);
      assert.deepEqual(merged.fields, v.expect.op.fields);
    }
  });
}

test('applyOp: put replaces, patch merges, delete removes', () => {
  assert.deepEqual(applyOp({ a: 1, b: 2 }, op({ kind: 'put', fields: { c: 3 } }, 1)), { c: 3 });
  assert.deepEqual(applyOp({ a: 1, b: 2 }, op({ kind: 'patch', fields: { b: 9 } }, 1)), { a: 1, b: 9 });
  assert.equal(applyOp(null, op({ kind: 'patch', fields: { b: 9 } }, 1)), null, 'a patch never creates');
  assert.equal(applyOp({ a: 1 }, op({ kind: 'delete' }, 1)), null);
});

test('applyOp does not mutate its input', () => {
  const before = { a: 1 };
  const fields = { b: 2 };
  applyOp(before, op({ kind: 'patch', fields }, 1));
  assert.deepEqual(before, { a: 1 });
  const put = applyOp(null, op({ kind: 'put', fields }, 1));
  put.b = 3;
  assert.deepEqual(fields, { b: 2 });
});
