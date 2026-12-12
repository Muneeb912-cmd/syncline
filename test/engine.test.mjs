// The engine against the reference server, in-process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSyncEngine, memoryStorage, syncError } from '@syncline/core';
import { createSyncServer } from '@syncline/server';
import { manualTimers, seededRandom, serverTransport } from './support/harness.mjs';

const T0 = 1_733_900_000_000;

function setup(serverOptions = {}, engineOptions = {}) {
  const clock = { now: T0 };
  const server = createSyncServer({ collections: { todos: {}, notes: {} }, now: () => clock.now, ...serverOptions });
  let seed = 1;
  const make = (extra = {}) => {
    const engine = createSyncEngine({
      storage: memoryStorage(),
      transport: serverTransport(server),
      collections: { todos: {} },
      schemaVersion: 1,
      wallClock: () => clock.now,
      random: seededRandom(seed++),
      timers: manualTimers,
      ...engineOptions,
      ...extra,
    });
    return engine;
  };
  return { clock, server, make };
}

async function opened(engine) {
  await engine.open();
  return engine;
}

const strip = (records) => records.map(({ id, ...rest }) => rest);

test('writes are local first and resolve with the record', async () => {
  const { make } = setup();
  const a = await opened(make());
  const events = [];
  a.on('changed', (e) => events.push(e));
  const todo = await a.put('todos', { title: 'milk' });
  assert.match(todo.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await a.get('todos', todo.id), { id: todo.id, title: 'milk' });
  assert.deepEqual(await a.patch('todos', todo.id, { done: true }), { id: todo.id, title: 'milk', done: true });
  assert.equal(await a.pendingCount(), 1, 'put + patch compact into one op');
  assert.deepEqual(events.map((e) => [e.source, e.upserted.length, e.removed.length]), [['local', 1, 0], ['local', 1, 0]]);
  assert.equal(await a.remove('todos', todo.id), true);
  assert.equal(await a.remove('todos', todo.id), false, 'nothing left to delete');
  assert.equal(await a.pendingCount(), 0, 'a create the server never saw, then a delete, cancel out');
  assert.equal(events.at(-1).removed[0], todo.id);
});

test('bad writes are refused before anything is stored', async () => {
  const { make } = setup();
  const a = await opened(make());
  await assert.rejects(a.patch('todos', 'missing', { x: 1 }), (e) => e.code === 'NOT_FOUND');
  await assert.rejects(a.put('nope', { x: 1 }), (e) => e.code === 'INVALID');
  await assert.rejects(a.put('todos', { $secret: 1 }), (e) => e.code === 'INVALID');
  await assert.rejects(a.put('todos', { when: new Date() }), (e) => e.code === 'INVALID');
  await assert.rejects(a.put('todos', { id: 7, x: 1 }), (e) => e.code === 'INVALID');
  assert.equal(await a.pendingCount(), 0);
  await assert.rejects(make().put('todos', { x: 1 }), (e) => e.code === 'CLOSED', 'not opened yet');
});

test('two clients converge, keeping edits to different fields', async () => {
  const { make, clock } = setup();
  const a = await opened(make());
  const b = await opened(make());
  const todo = await a.put('todos', { title: 'milk', done: false });
  assert.deepEqual(await a.sync(), { ok: true, pushed: 1, pulled: 1 });
  await b.sync();
  clock.now += 10;
  await b.patch('todos', todo.id, { title: 'oat milk' });
  clock.now += 10;
  await a.patch('todos', todo.id, { done: true });
  await b.sync();
  await a.sync();
  await b.sync();
  const expected = [{ id: todo.id, title: 'oat milk', done: true }];
  assert.deepEqual(await a.getAll('todos'), expected);
  assert.deepEqual(await b.getAll('todos'), expected);
  assert.equal(a.status().pending, 0);
  assert.equal(typeof a.status().lastSyncedAt, 'number');
});

test('a rejected write is rolled back and reported', async () => {
  const { make } = setup({ validate: (op) => (String(op.fields.title ?? '').length > 5 ? 'title is too long' : null) });
  const a = await opened(make());
  const todo = await a.put('todos', { title: 'ok' });
  await a.sync();
  const rejected = [];
  a.on('rejected', (r) => rejected.push(r));
  await a.patch('todos', todo.id, { title: 'far too long' });
  assert.equal((await a.get('todos', todo.id)).title, 'far too long', 'optimistic');
  await a.sync();
  assert.equal((await a.get('todos', todo.id)).title, 'ok', 'rolled back to the server state');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].code, 'VALIDATION');
  assert.equal(rejected[0].message, 'title is too long');
  assert.equal(await a.pendingCount(), 0);
});

test('manual policy: a conflict is stored and the server version shown', async () => {
  const { make, clock } = setup({ collections: { todos: { conflict: 'manual' } } });
  const a = await opened(make());
  const b = await opened(make());
  const todo = await a.put('todos', { title: 'v1' });
  await a.sync();
  await b.sync();
  clock.now += 1;
  await b.patch('todos', todo.id, { title: 'from b' });
  await b.sync();
  await a.patch('todos', todo.id, { title: 'from a' });
  const seen = [];
  a.on('conflict', (c) => seen.push(c));
  await a.sync();
  assert.equal((await a.get('todos', todo.id)).title, 'from b');
  const conflicts = await a.conflicts();
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].op.fields.title, 'from a');
  assert.equal(conflicts[0].server.fields.title, 'from b');
  assert.deepEqual(seen, conflicts);
  await a.dismissConflict(conflicts[0].id);
  assert.deepEqual(await a.conflicts(), []);
});

test('auth errors pause syncing until resume()', async () => {
  const { make, server } = setup();
  let token = 'expired';
  const inner = serverTransport(server);
  const transport = {
    push: (r) => (token === 'ok' ? inner.push(r) : Promise.reject(syncError('AUTH', '401'))),
    pull: (r) => (token === 'ok' ? inner.pull(r) : Promise.reject(syncError('AUTH', '401'))),
  };
  const a = await opened(make({ transport }));
  await a.put('todos', { title: 'x' });
  const r = await a.sync();
  assert.equal(r.ok, false);
  assert.equal(a.status().paused, 'auth');
  assert.equal((await a.sync()).ok, false, 'still paused');
  token = 'ok';
  a.resume();
  assert.equal(a.status().paused, null);
  assert.equal((await a.sync()).ok, true);
  assert.equal(await a.pendingCount(), 0);
});

test('UPGRADE_REQUIRED pauses syncing; local writes keep working', async () => {
  const { make } = setup({ minSchemaVersion: 2 });
  const a = await opened(make());
  await a.put('todos', { title: 'x' });
  await a.sync();
  assert.equal(a.status().paused, 'upgrade');
  await a.put('todos', { title: 'still works offline' });
  assert.equal((await a.getAll('todos')).length, 2);
});

test('a protocol violation from the server pauses with an error', async () => {
  const { make } = setup();
  const transport = { push: async () => ({ nonsense: true }), pull: async () => ({ changes: 'no' }) };
  const a = await opened(make({ transport }));
  const errors = [];
  a.on('error', (e) => errors.push(e));
  await a.put('todos', { title: 'x' });
  const r = await a.sync();
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'BAD_RESPONSE');
  assert.equal(a.status().paused, 'error');
  assert.equal(errors.length, 1);
  assert.equal(await a.pendingCount(), 1, 'the op is kept');
});

test('after RESET_REQUIRED the client resyncs and keeps its pending writes', async () => {
  const { make, clock, server } = setup({ tombstoneRetentionMs: 1000 });
  const a = await opened(make());
  const b = await opened(make());
  const gone = await a.put('todos', { title: 'will be deleted' });
  const kept = await a.put('todos', { title: 'kept' });
  await a.sync();
  await b.sync();
  assert.equal((await b.getAll('todos')).length, 2);
  await a.remove('todos', gone.id);
  await a.sync();
  clock.now += 5000;
  assert.equal(await server.pruneTombstones(), 1);
  await b.patch('todos', kept.id, { done: true }); // pending while b resets
  const r = await b.sync();
  assert.equal(r.ok, true);
  assert.deepEqual(strip(await b.getAll('todos')), [{ title: 'kept', done: true }]);
  await a.sync();
  assert.deepEqual(strip(await a.getAll('todos')), [{ title: 'kept', done: true }]);
});

test('unsynced writes survive a restart', async () => {
  const { make } = setup();
  const storage = memoryStorage();
  const first = await opened(make({ storage }));
  await first.put('todos', { title: 'before crash' });
  const clientId = first.clientId;
  // No close(): the process "dies". A new engine opens the same storage.
  const second = await opened(make({ storage }));
  assert.equal(second.clientId, clientId);
  assert.equal(await second.pendingCount(), 1);
  assert.equal((await second.sync()).pushed, 1);
  assert.equal(await second.pendingCount(), 0);
});

test('wipe() deletes everything and starts as a new client', async () => {
  const { make } = setup();
  const a = await opened(make());
  const todo = await a.put('todos', { title: 'x' });
  const before = a.clientId;
  const removed = [];
  a.on('changed', (e) => removed.push(...e.removed));
  await a.wipe();
  assert.notEqual(a.clientId, before);
  assert.deepEqual(await a.getAll('todos'), []);
  assert.equal(await a.pendingCount(), 0);
  assert.deepEqual(removed, [todo.id]);
  await a.sync();
  assert.deepEqual(strip(await a.getAll('todos')), [], 'the unsynced record never reached the server');
});

test('unknown collections are ignored, unknown fields are kept', async () => {
  const { make } = setup();
  const writer = await opened(make({ collections: { todos: {}, notes: {} } }));
  await writer.put('notes', { body: 'not for the reader' });
  await writer.put('todos', { title: 'x', addedInV2: { nested: [1, 2] } });
  await writer.sync();
  const reader = await opened(make());
  await reader.sync();
  assert.deepEqual(strip(await reader.getAll('todos')), [{ title: 'x', addedInV2: { nested: [1, 2] } }]);
  await assert.rejects(reader.getAll('notes').then(() => reader.put('notes', {})), (e) => e.code === 'INVALID');
});

test('remote changes arrive as one batched event per page', async () => {
  const { make } = setup();
  const a = await opened(make());
  for (let i = 0; i < 5; i++) await a.put('todos', { n: i });
  await a.sync();
  const b = await opened(make());
  const events = [];
  b.on('changed', (e) => events.push(e));
  await b.sync();
  assert.equal(events.length, 1);
  assert.equal(events[0].source, 'remote');
  assert.equal(events[0].upserted.length, 5);
});

test('scheduling: start, debounce after writes, backoff after failures, offline waits', async () => {
  const { make, server } = setup();
  const scheduled = [];
  const timers = {
    setTimeout: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      scheduled.push(t);
      return t;
    },
    clearTimeout: (t) => t && (t.cleared = true),
  };
  const fire = async () => {
    const t = scheduled.filter((s) => !s.cleared).pop();
    t.cleared = true;
    t.fn();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };
  let failing = true;
  const inner = serverTransport(server);
  const transport = {
    push: (r) => (failing ? Promise.reject(syncError('NETWORK', 'down')) : inner.push(r)),
    pull: (r) => (failing ? Promise.reject(syncError('NETWORK', 'down')) : inner.pull(r)),
  };
  const a = await opened(make({ timers, transport, debounceMs: 1000, pollIntervalMs: 60_000, backoff: { baseMs: 1000, maxMs: 8000 } }));
  a.start();
  assert.equal(scheduled.at(-1).ms, 0, 'syncs right away on start');
  await fire();
  assert.equal(a.status().online, false);
  assert.equal(a.status().error, 'NETWORK');
  const backoff = scheduled.at(-1).ms;
  assert.ok(backoff >= 0 && backoff < 1000, `first backoff within base: ${backoff}`);
  failing = false;
  await fire();
  assert.equal(a.status().online, true);
  assert.equal(scheduled.at(-1).ms, 60_000, 'then polls');
  await a.put('todos', { title: 'x' });
  assert.equal(scheduled.at(-1).ms, 1000, 'a write moves the next sync to the debounce delay');
  a.setOnline(false);
  const before = (await a.pendingCount());
  await fire(); // timer fires while offline: no sync
  assert.equal(await a.pendingCount(), before);
  a.setOnline(true);
  await fire();
  assert.equal(await a.pendingCount(), 0);
  a.stop();
  assert.ok(scheduled.every((s) => s.cleared), 'stop() clears the timer');
  await a.close();
});

test('concurrent sync() calls coalesce', async () => {
  const { make } = setup();
  const a = await opened(make());
  await a.put('todos', { title: 'x' });
  const [r1, r2, r3] = await Promise.all([a.sync(), a.sync(), a.sync()]);
  assert.equal(r1.pushed, 1);
  assert.equal(r2.pushed + r3.pushed, 0);
  assert.equal(r2, r3, 'calls made during a run share the follow-up run');
});

test('batch() stores every change or none, and answers in order', async () => {
  const { make } = setup();
  const a = await opened(make());
  const old = await a.put('todos', { title: 'old' });
  const events = [];
  a.on('changed', (e) => events.push(e));
  const [created, patched, deleted] = await a.batch([
    { kind: 'put', collection: 'todos', record: { title: 'new' } },
    { kind: 'patch', collection: 'todos', id: old.id, fields: { done: true } },
    { kind: 'delete', collection: 'todos', id: 'missing' },
  ]);
  assert.equal(created.title, 'new');
  assert.deepEqual(patched, { id: old.id, title: 'old', done: true });
  assert.equal(deleted, null);
  assert.equal(events.length, 1, 'one event for the whole batch');

  await assert.rejects(a.batch([
    { kind: 'put', collection: 'todos', record: { title: 'lost' } },
    { kind: 'patch', collection: 'todos', id: 'missing', fields: {} },
  ]), (e) => e.code === 'NOT_FOUND');
  assert.equal((await a.getAll('todos')).length, 2, 'the first write was rolled back');
  assert.deepEqual(await a.batch([]), []);
});

test('list() pages through a collection in id order', async () => {
  const { make } = setup();
  const a = await opened(make());
  await a.batch(['c', 'a', 'e', 'b', 'd'].map((id) => ({ kind: 'put', collection: 'todos', record: { id } })));
  const ids = async (page) => (await a.list('todos', page)).map((r) => r.id);
  assert.deepEqual(await ids({ limit: 2 }), ['a', 'b']);
  assert.deepEqual(await ids({ after: 'b', limit: 2 }), ['c', 'd']);
  assert.deepEqual(await ids({ after: 'd', limit: 2 }), ['e']);
});

test('collections can bring their own ids and validation', async () => {
  const { make } = setup();
  let n = 0;
  const a = await opened(make({ collections: { todos: { generateId: () => `todo-${++n}`, validate: ({ kind, fields }) => (kind === 'put' && !fields.title ? 'title is required' : null) } } }));
  assert.equal((await a.put('todos', { title: 'x' })).id, 'todo-1');
  await assert.rejects(a.put('todos', {}), (e) => e.code === 'INVALID' && /title is required/.test(e.message));
  assert.equal(await a.pendingCount(), 1);
});

test('a storage adapter may be a class', async () => {
  const { make } = setup();
  const inner = memoryStorage();
  const names = [];
  await inner.open();
  await inner.transaction(async (tx) => names.push(...Object.keys(tx)));
  class Tx {
    #tx;
    constructor(tx) { this.#tx = tx; }
    call(name, args) { return this.#tx[name](...args); }
  }
  for (const name of names) Object.defineProperty(Tx.prototype, name, { value(...args) { return this.call(name, args); } });
  const storage = { open: () => inner.open(), close: () => inner.close(), transaction: (fn) => inner.transaction((tx) => fn(new Tx(tx))) };
  const a = await opened(make());
  const b = await opened(make({ storage }));
  await a.put('todos', { title: 'x' });
  await a.sync();
  assert.equal((await b.sync()).ok, true);
  assert.equal((await b.getAll('todos')).length, 1);
});

test('a first sync may take any number of pages, but a cursor that stands still is an error', async () => {
  const { make } = setup();
  const pages = 1500;
  const page = (n) => ({ changes: [{ collection: 'todos', id: `r${n}`, version: String(n), deleted: false, fields: {} }], cursor: String(n), hasMore: n < pages, serverHlc: '001733900000000:00000:server' });
  const big = await opened(make({ transport: { push: async () => ({}), pull: async ({ cursor }) => page(Number(cursor ?? 0) + 1) } }));
  assert.deepEqual(await big.sync(), { ok: true, pushed: 0, pulled: pages });
  const stuck = await opened(make({ transport: { push: async () => ({}), pull: async () => ({ ...page(1), cursor: 'same' }) } }));
  assert.equal((await stuck.sync()).error.code, 'BAD_RESPONSE');
});

test('a pulled page is read from storage in batches, not record by record', async () => {
  const { make } = setup();
  const a = await opened(make());
  await a.batch(Array.from({ length: 300 }, (_, n) => ({ kind: 'put', collection: 'todos', record: { n } })));
  await a.sync();
  const calls = {};
  const inner = memoryStorage();
  const storage = {
    ...inner,
    transaction: (fn) => inner.transaction((tx) => fn(Object.fromEntries(Object.entries(tx).map(([name, f]) => [name, (...args) => ((calls[name] = (calls[name] ?? 0) + 1), f(...args))])))),
  };
  const b = await opened(make({ storage }));
  await b.sync();
  assert.equal((await b.getAll('todos')).length, 300);
  assert.equal(calls.getRecords, 1);
  assert.equal(calls.getShadows, 1);
  assert.equal(calls.getRecord ?? 0, 0);
  assert.equal(calls.getShadow ?? 0, 0);
});
