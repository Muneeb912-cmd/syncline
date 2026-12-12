// The ServerStore contract (packages/server/src/store.ts), as tests every store must pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const rec = (id, version, extra = {}) => ({ collection: 'items', id, partition: 'p', fields: { n: version }, deleted: false, version, fieldHlc: { n: 'h' }, deleteHlc: null, lastClientId: 'c', deletedAt: null, ...extra });
const tomb = (id, version, deletedAt, extra = {}) => rec(id, version, { deleted: true, deletedAt, fields: {}, deleteHlc: 'h', ...extra });

export function storeContract(name, makeStore) {
  const put = (store, ...records) => store.transaction('write', async (tx) => { for (const r of records) await tx.putRecord(r); });
  const changes = (store, q) => store.transaction('read', (tx) => tx.listChanges({ after: 0, limit: 100, partitions: null, ...q }));
  const versions = async (store, q) => (await changes(store, q)).map((r) => r.version);

  test(`${name}: keeps records, clients and counters exactly`, async () => {
    const store = makeStore();
    const full = rec('a', 1, { fields: { s: 'é"\u0000', n: 1.5, deep: { list: [null, true] }, constructor: 1 }, fieldHlc: { s: 'x', gone: 'y' } });
    const client = { clientId: 'c', userId: 'u', lastSeq: 7, lastPushAt: 1_733_900_000_000 };
    const meta = { head: 1, prunedVersion: 0, hlc: 'h1' };
    await store.transaction('write', async (tx) => {
      assert.deepEqual(await tx.getMeta(), { head: 0, prunedVersion: 0, hlc: null });
      await tx.putRecord(full);
      assert.deepEqual(await tx.getRecord('items', 'a'), full, 'a transaction sees its own writes');
      await tx.putClient(client);
      await tx.setMeta(meta);
    });
    await store.transaction('read', async (tx) => {
      assert.deepEqual(await tx.getRecord('items', 'a'), full);
      assert.equal(await tx.getRecord('other', 'a'), null);
      assert.deepEqual(await tx.getClient('c'), client);
      assert.equal(await tx.getClient('missing'), null);
      assert.deepEqual(await tx.getMeta(), meta);
    });
  });

  test(`${name}: a failed transaction keeps nothing`, async () => {
    const store = makeStore();
    await put(store, rec('a', 1), tomb('b', 2, 10));
    await assert.rejects(store.transaction('write', async (tx) => {
      await tx.putRecord(rec('a', 3));
      await tx.deleteTombstones(100);
      await tx.setMeta({ head: 3, prunedVersion: 2, hlc: 'h' });
      throw new Error('boom');
    }), /boom/);
    assert.deepEqual(await versions(store), [1, 2]);
    assert.equal((await store.transaction('read', (tx) => tx.getMeta())).head, 0);
  });

  test(`${name}: lists changes in version order, whatever the order of writes`, async () => {
    const store = makeStore();
    await put(store, rec('a', 1), rec('b', 2), rec('a', 3)); // a moves behind b in one transaction
    assert.deepEqual(await versions(store), [2, 3]);
    assert.deepEqual(await versions(store, { after: 2 }), [3]);
    await put(store, rec('b', 4));
    assert.deepEqual(await versions(store), [3, 4]);
    assert.deepEqual(await versions(store, { limit: 1 }), [3]);
    assert.deepEqual(await versions(store, { after: 4 }), []);
  });

  test(`${name}: filters by partition and merges several`, async () => {
    const store = makeStore();
    await put(store, rec('a', 1), rec('b', 2, { partition: 'q' }), rec('c', 3), rec('d', 4, { partition: 'r' }), rec('e', 5, { partition: 'q' }));
    assert.deepEqual(await versions(store, { partitions: ['p'] }), [1, 3]);
    assert.deepEqual(await versions(store, { partitions: ['q', 'p'] }), [1, 2, 3, 5]);
    assert.deepEqual(await versions(store, { partitions: ['q', 'p'], after: 1, limit: 2 }), [2, 3]);
    assert.deepEqual(await versions(store, { partitions: ['nope'] }), []);
    assert.deepEqual(await versions(store, { partitions: [] }), []);
  });

  test(`${name}: removes old tombstones and idle clients only`, async () => {
    const store = makeStore();
    await put(store, rec('live', 1), tomb('old', 2, 10), tomb('new', 3, 30));
    await store.transaction('write', async (tx) => {
      await tx.putClient({ clientId: 'idle', userId: 'u', lastSeq: 1, lastPushAt: 10 });
      await tx.putClient({ clientId: 'busy', userId: 'u', lastSeq: 1, lastPushAt: 30 });
    });
    await store.transaction('write', async (tx) => {
      assert.deepEqual(await tx.deleteTombstones(20), { count: 1, maxVersion: 2 });
      assert.equal(await tx.deleteClients(20), 1);
    });
    assert.deepEqual(await versions(store), [1, 3]);
    await store.transaction('read', async (tx) => {
      assert.equal(await tx.getClient('idle'), null);
      assert.ok(await tx.getClient('busy'));
    });
    await put(store, rec('old', 4));
    assert.deepEqual(await versions(store), [1, 3, 4], 'a pruned id can be used again');
  });

  test(`${name}: write transactions do not overlap`, async () => {
    const store = makeStore();
    const next = () => store.transaction('write', async (tx) => {
      const meta = await tx.getMeta();
      await new Promise((r) => setTimeout(r, 2));
      await tx.setMeta({ ...meta, head: meta.head + 1 });
    });
    await Promise.all([next(), next(), next(), next()]);
    assert.equal((await store.transaction('read', (tx) => tx.getMeta())).head, 4);
  });

  test(`${name}: survives many rewrites of the same records`, async () => {
    const store = makeStore();
    let v = 0;
    for (let i = 0; i < 400; i++) await put(store, rec(`r${i % 3}`, ++v));
    assert.deepEqual(await versions(store), [398, 399, 400]);
  });
}
