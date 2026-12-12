// Server hooks: partitions, access, custom conflicts, backend writes and failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSyncServer, memoryStore } from '@syncline/server';

const T0 = 1_733_900_000_000;
const u = (userId) => ({ userId });
function harness(options = {}) {
  const errors = [];
  const server = createSyncServer({ collections: { items: {} }, now: () => T0, onError: (e) => errors.push(e), ...options });
  const seqs = {};
  const push = async (user, clientId, ...ops) => {
    const full = ops.map((o) => {
      const seq = (seqs[clientId] = (seqs[clientId] ?? 0) + 1);
      return { opId: `${clientId}-${seq}`, clientId, seq, collection: 'items', baseVersion: null, hlc: `00173390000000${seq}:00000:${clientId}`, ...o };
    });
    const r = await server.push({ protocol: 1, schemaVersion: 1, clientId, ops: full }, u(user));
    return r.status === 200 ? r.body.results : r;
  };
  const pull = async (user, cursor = null, limit = 1000) => (await server.pull({ protocol: 1, schemaVersion: 1, clientId: `pull-${user}`, cursor, limit }, u(user)));
  return { server, push, pull, errors };
}
const put = (recordId, fields, extra) => ({ recordId, kind: 'put', fields, ...extra });
const ids = (r) => r.body.changes.map((c) => c.id);

test('gaining or losing a partition restarts the sync, which adds and removes records', async () => {
  const access = { a: ['team1', 'team2'], b: ['team1'] };
  const { push, pull } = harness({ partitions: { of: (_ctx, op) => op.fields?.team ?? null, readable: async (ctx) => access[ctx.userId] } });
  await push('a', 'A', put('r1', { team: 'team1' }), put('r2', { team: 'team2' }));
  const before = await pull('b');
  assert.deepEqual(ids(before), ['r1']);
  access.b = ['team2'];
  const stale = await pull('b', before.body.cursor);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'RESET_REQUIRED');
  assert.deepEqual(ids(await pull('b')), ['r2']);
  assert.equal((await push('b', 'B', put('r1', { team: 'team1' })))[0].code, 'FORBIDDEN');
  assert.equal((await push('b', 'B', put('new', { team: 'team1' })))[0].code, 'FORBIDDEN', 'cannot create in a partition it cannot read');
  assert.equal((await push('b', 'B', put('new', {})))[0].code, 'FORBIDDEN', 'of() returned null');
  assert.equal((await push('b', 'B', { recordId: 'never', kind: 'delete' }))[0].status, 'applied', 'deleting what never existed is fine');
});

test('a record that stops passing canRead is removed from devices that have it', async () => {
  const { push, pull } = harness({ canRead: async (ctx, r) => ctx.userId === 'owner' || r.fields.public === true });
  await push('owner', 'A', put('r1', { public: true }));
  const first = await pull('guest');
  assert.deepEqual(ids(first), ['r1']);
  await push('owner', 'A', { recordId: 'r1', kind: 'patch', fields: { public: false, secret: 'x' } });
  const second = await pull('guest', first.body.cursor);
  assert.deepEqual(second.body.changes, [{ collection: 'items', id: 'r1', version: '2', deleted: true }]);
  assert.deepEqual(ids(await pull('guest')), [], 'a first sync never mentions it');
  const [answer] = await push('guest', 'G', { recordId: 'r1', kind: 'patch', fields: { x: 1 } });
  assert.equal(answer.deleted, true);
  assert.ok(!('fields' in answer), 'push answers hide it too');
});

test('a custom resolver decides conflicts, and only conflicts', async () => {
  const calls = [];
  let next;
  const { push } = harness({ collections: { items: { conflict: async (input) => { calls.push(input); return next; } } } });
  await push('a', 'A', put('r', { tags: ['x'], n: 1 }));
  await push('a', 'A', { recordId: 'r', kind: 'patch', fields: { n: 2 } });
  assert.equal(calls.length, 0, "a client's own earlier op is not a conflict");

  const edit = (fields) => push('b', 'B', { recordId: 'r', kind: 'patch', fields });
  next = 'ignore';
  assert.deepEqual((await edit({ n: 9 }))[0].fields, { tags: ['x'], n: 2 });
  assert.equal(calls[0].op.fields.n, 9);
  assert.equal(calls[0].current.fields.n, 2);
  assert.equal(calls[0].ctx.userId, 'b');
  next = 'conflict';
  assert.equal((await edit({ n: 9 }))[0].status, 'conflict');
  next = { fields: { tags: ['x', 'y'], n: 2 } };
  const [merged] = await edit({ tags: ['y'] });
  assert.equal(merged.status, 'merged');
  assert.deepEqual(merged.fields, { tags: ['x', 'y'], n: 2 });
  next = 'apply';
  const [applied] = await push('a', 'A', { recordId: 'r', kind: 'patch', fields: { n: 10 } });
  assert.equal(applied.status, 'applied');
  assert.equal(applied.fields.n, 10);
});

test('a failing hook answers 500, applies nothing, and a retry works', async () => {
  let broken = true;
  const { server, errors } = harness({ authorize: async (_ctx, op) => { if (broken && op.recordId === 'r2') throw new Error('db down'); return true; } });
  const op = (seq, recordId) => ({ opId: `A-${seq}`, clientId: 'A', seq, collection: 'items', recordId, kind: 'put', fields: {}, baseVersion: null, hlc: `00173390000000${seq}:00000:A` });
  const body = { protocol: 1, schemaVersion: 1, clientId: 'A', ops: [op(1, 'r1'), op(2, 'r2')] };
  const failed = await server.push(body, u('a'));
  assert.equal(failed.status, 500);
  assert.ok(!JSON.stringify(failed.body).includes('db down'), 'no internal details in the answer');
  assert.equal(errors[0].message, 'db down');
  assert.deepEqual(await server.records(), []);
  broken = false;
  assert.deepEqual((await server.push(body, u('a'))).body.results.map((r) => r.status), ['applied', 'applied']);
});

test('a resolver that returns nonsense answers 500 and changes nothing', async () => {
  const { server, push, errors } = harness({ collections: { items: { conflict: () => ({ fields: { id: 'x' } }) } } });
  await push('a', 'A', put('r', { n: 1 }));
  assert.equal((await push('b', 'B', put('r', { n: 2 }))).status, 500);
  assert.match(errors[0].message, /resolver for "items"/);
  assert.deepEqual((await server.records())[0].fields, { n: 1 });
});

test('write() changes records from the backend, all or none', async () => {
  const commits = [];
  const { server, push, pull } = harness({ partitions: { of: (ctx) => ctx.userId, readable: (ctx) => [ctx.userId] }, onCommit: (e) => commits.push(e) });
  await push('a', 'A', put('r', { n: 1 }));
  const { cursor } = (await pull('a')).body;
  const states = await server.write([
    { kind: 'patch', collection: 'items', id: 'r', fields: { approved: true } },
    { kind: 'put', collection: 'items', id: 'welcome', fields: { text: 'hi' }, partition: 'a' },
    { kind: 'patch', collection: 'items', id: 'missing', fields: { x: 1 } },
  ]);
  assert.deepEqual(states.map((s) => s.version), ['2', '3', null]);
  assert.deepEqual((await pull('a', cursor)).body.changes.map((c) => c.fields), [{ n: 1, approved: true }, { text: 'hi' }]);
  assert.deepEqual(commits.map((c) => [c.clientId, c.records.length]), [['A', 1], ['server', 2]]);

  await assert.rejects(server.write([{ kind: 'delete', collection: 'items', id: 'r' }, { kind: 'put', collection: 'items', id: 'x', fields: {} }]), /needs a partition/);
  assert.equal((await server.records()).find((r) => r.id === 'r').deleted, false, 'the delete was rolled back');
});

test('a client ahead of the server, after a restored backup, starts over', async () => {
  const { pull } = harness();
  assert.equal((await pull('a', '500')).body.code, 'RESET_REQUIRED');
});

test('an error in onCommit does not fail the push', async () => {
  const { push, errors } = harness({ onCommit: () => { throw new Error('webhook down'); } });
  assert.equal((await push('a', 'A', put('r', {})))[0].status, 'applied');
  assert.equal(errors.length, 1);
});

test('validate sees the user and may be async', async () => {
  const { push } = harness({ validate: async (op, ctx) => (op.fields.by === ctx.userId ? null : 'wrong author') });
  assert.deepEqual((await push('a', 'A', put('r1', { by: 'a' }), put('r2', { by: 'b' }))).map((r) => r.status), ['applied', 'rejected']);
});

test('clientRetentionMs forgets idle clients, but never before tombstones expire', async () => {
  let now = T0;
  const { server, push } = harness({ now: () => now, tombstoneRetentionMs: 1000, clientRetentionMs: 10 });
  await push('a', 'A', put('r', {}));
  now += 500;
  await server.pruneTombstones();
  assert.equal((await push('b', 'A', put('r', {}))).status, 403, 'still bound to user a');
  now += 2000;
  await server.pruneTombstones();
  assert.equal((await push('b', 'A', put('r', {})))[0].status, 'applied');
});

test("the server's clock does not go back after a restart", async () => {
  const store = memoryStore();
  const { push } = harness({ store });
  // This phone's clock is 30 minutes fast, which the server accepts.
  await push('a', 'A', put('r', { n: 1 }, { hlc: `${String(T0 + 30 * 60_000).padStart(15, '0')}:00000:A` }));
  const restarted = harness({ store });
  const [state] = await restarted.server.write([{ kind: 'patch', collection: 'items', id: 'r', fields: { n: 2 } }]);
  assert.deepEqual(state.fields, { n: 2 }, 'a later backend write wins');
});
