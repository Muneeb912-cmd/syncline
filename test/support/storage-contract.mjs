// The storage adapter contract (packages/core/src/storage.ts), as tests every adapter must pass.
// Phase 4 runs the same suite against IndexedDB and the native SQLite adapter.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const op = (seq, extra = {}) => ({ opId: `op-${seq}`, clientId: 'c', seq, collection: 't', recordId: 'r1', kind: 'patch', fields: { n: seq }, baseVersion: null, hlc: `00000000000000${seq}:00000:c`, sent: false, ...extra });

export function storageContract(name, makeAdapter) {
  const fresh = async () => {
    const s = makeAdapter();
    await s.open();
    return s;
  };

  test(`${name}: committed writes are visible to later transactions`, async () => {
    const s = await fresh();
    await s.transaction(async (tx) => {
      await tx.putRecord('t', { id: 'a', fields: { x: 1 }, version: '3' });
      await tx.putShadow('t', { id: 'a', fields: null, version: null });
      await tx.putOp(op(1));
      await tx.setMeta('k', 'v');
    });
    await s.transaction(async (tx) => {
      assert.deepEqual(await tx.getRecord('t', 'a'), { id: 'a', fields: { x: 1 }, version: '3' });
      assert.deepEqual(await tx.getShadow('t', 'a'), { id: 'a', fields: null, version: null });
      assert.deepEqual(await tx.listShadowIds('t'), ['a']);
      assert.equal((await tx.listOps()).length, 1);
      assert.equal(await tx.getMeta('k'), 'v');
      assert.equal(await tx.getMeta('missing'), null);
      assert.equal(await tx.getRecord('t', 'missing'), null);
    });
  });

  test(`${name}: a transaction that throws keeps nothing`, async () => {
    const s = await fresh();
    await s.transaction((tx) => tx.putRecord('t', { id: 'keep', fields: {}, version: null }));
    await assert.rejects(
      s.transaction(async (tx) => {
        await tx.putRecord('t', { id: 'lost', fields: {}, version: null });
        await tx.deleteRecord('t', 'keep');
        await tx.putOp(op(1));
        await tx.clear();
        throw new Error('boom');
      }),
      /boom/,
    );
    await s.transaction(async (tx) => {
      assert.equal(await tx.getRecord('t', 'lost'), null);
      assert.ok(await tx.getRecord('t', 'keep'));
      assert.equal(await tx.countOps(), 0);
    });
  });

  test(`${name}: reads inside a transaction see its own writes`, async () => {
    const s = await fresh();
    await s.transaction(async (tx) => {
      await tx.putRecord('t', { id: 'a', fields: { v: 1 }, version: null });
      assert.deepEqual((await tx.getRecord('t', 'a')).fields, { v: 1 });
      await tx.deleteRecord('t', 'a');
      assert.equal(await tx.getRecord('t', 'a'), null);
      assert.deepEqual(await tx.listRecords('t'), []);
    });
  });

  test(`${name}: collections are separate`, async () => {
    const s = await fresh();
    await s.transaction(async (tx) => {
      await tx.putRecord('a', { id: 'x', fields: { in: 'a' }, version: null });
      await tx.putRecord('b', { id: 'x', fields: { in: 'b' }, version: null });
      await tx.putShadow('a', { id: 'x', fields: null, version: null });
    });
    await s.transaction(async (tx) => {
      assert.deepEqual((await tx.listRecords('a')).map((r) => r.fields.in), ['a']);
      assert.deepEqual((await tx.getRecord('b', 'x')).fields, { in: 'b' });
      assert.deepEqual(await tx.listShadowIds('b'), []);
    });
  });

  test(`${name}: batched reads and pages`, async () => {
    const s = await fresh();
    const ids = (rows) => rows.map((r) => r.id);
    const row = (id) => ({ id, fields: { of: id }, version: null });
    await s.transaction(async (tx) => {
      for (const id of ['b', 'B', 'a', 'é', 'c']) await tx.putRecord('t', row(id));
      await tx.putRecord('u', row('a'));
      await tx.putShadow('t', row('b'));
    });
    await s.transaction(async (tx) => {
      await tx.deleteRecord('t', 'c');
      await tx.putRecord('t', row('d'));
      const check = async () => {
        assert.deepEqual(ids(await tx.listRecords('t')), ['B', 'a', 'b', 'd', 'é'], 'plain string order');
        assert.deepEqual(ids(await tx.listRecords('t', { limit: 2 })), ['B', 'a']);
        assert.deepEqual(ids(await tx.listRecords('t', { after: 'a', limit: 2 })), ['b', 'd']);
        assert.deepEqual(ids(await tx.listRecords('t', { after: 'é' })), []);
        assert.deepEqual(ids(await tx.getRecords('t', ['d', 'c', 'nope', 'a'])).sort(), ['a', 'd']);
        assert.deepEqual(ids(await tx.getShadows('t', ['a', 'b'])), ['b']);
        assert.deepEqual(await tx.getRecords('t', []), []);
      };
      await check();
    });
  });

  test(`${name}: ops come back in seq order and putOp replaces by opId`, async () => {
    const s = await fresh();
    await s.transaction(async (tx) => {
      for (const n of [5, 2, 9, 1]) await tx.putOp(op(n, { recordId: n % 2 ? 'r1' : 'r2' }));
      await tx.putOp(op(2, { fields: { n: 'replaced' }, recordId: 'r2' }));
    });
    await s.transaction(async (tx) => {
      assert.deepEqual((await tx.listOps()).map((o) => o.seq), [1, 2, 5, 9]);
      assert.deepEqual((await tx.listOps(2)).map((o) => o.seq), [1, 2]);
      assert.deepEqual((await tx.listRecordOps('t', 'r1')).map((o) => o.seq), [1, 5, 9]);
      assert.deepEqual((await tx.listRecordOps('t', 'r2'))[0].fields, { n: 'replaced' });
      await tx.deleteOp('op-5');
      assert.equal(await tx.countOps(), 3);
    });
  });

  test(`${name}: stored values are copies`, async () => {
    const s = await fresh();
    const fields = { list: [1] };
    await s.transaction((tx) => tx.putRecord('t', { id: 'a', fields, version: null }));
    fields.list.push(2);
    const read = await s.transaction((tx) => tx.getRecord('t', 'a'));
    assert.deepEqual(read.fields, { list: [1] });
    read.fields.list.push(3);
    assert.deepEqual((await s.transaction((tx) => tx.getRecord('t', 'a'))).fields, { list: [1] });
  });

  test(`${name}: conflicts and clear()`, async () => {
    const s = await fresh();
    const conflict = { id: 'op-1', collection: 't', recordId: 'r1', op: op(1), server: { version: '2', deleted: false, fields: { a: 1 } }, at: 5 };
    await s.transaction(async (tx) => {
      await tx.putConflict(conflict);
      await tx.putRecord('t', { id: 'a', fields: {}, version: null });
    });
    assert.deepEqual(await s.transaction((tx) => tx.listConflicts()), [conflict]);
    await s.transaction((tx) => tx.clear());
    await s.transaction(async (tx) => {
      assert.deepEqual(await tx.listConflicts(), []);
      assert.deepEqual(await tx.listRecords('t'), []);
      await tx.setMeta('after', 'clear');
    });
    assert.equal(await s.transaction((tx) => tx.getMeta('after')), 'clear');
  });

  test(`${name}: transactions do not overlap`, async () => {
    const s = await fresh();
    const order = [];
    const slow = s.transaction(async (tx) => {
      order.push('slow:start');
      await new Promise((r) => setTimeout(r, 20));
      await tx.setMeta('k', 'slow');
      order.push('slow:end');
    });
    const fast = s.transaction(async (tx) => {
      order.push('fast:start');
      await tx.setMeta('k', 'fast');
      order.push('fast:end');
    });
    await Promise.all([slow, fast]);
    assert.deepEqual(order, ['slow:start', 'slow:end', 'fast:start', 'fast:end']);
    assert.equal(await s.transaction((tx) => tx.getMeta('k')), 'fast');
  });
}
