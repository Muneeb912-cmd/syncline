import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSyncEngine, jsonEqual, memoryStorage } from '@syncline/core';
import { createSyncRedux, isSyncChange, isSyncConflict, isSyncHydrated, isSyncRejected, isSyncWriteFailed } from '@syncline/redux';
import { createSyncServer } from '@syncline/server';
import { manualTimers, seededRandom, serverTransport } from '../../../test/support/harness.mjs';
import { createStore } from '../../../test/support/mini-redux.mjs';

const tick = () => new Promise((r) => setImmediate(r));
const strip = (records) => records.map(({ id, ...rest }) => rest);

function world({ server: serverOptions = {}, collections = { todos: {}, notes: {} } } = {}) {
  let now = 1_733_900_000_000;
  let seed = 1;
  const server = createSyncServer({ collections: { todos: {}, notes: {} }, now: () => ++now, ...serverOptions });
  const engine = (extra = {}) => createSyncEngine({ storage: memoryStorage(), transport: serverTransport(server), collections, schemaVersion: 1, wallClock: () => ++now, random: seededRandom(seed++), timers: manualTimers, ...extra });
  return { server, engine };
}

function connect(engine, options, { reducers = {}, at = options?.name ?? 'syncline' } = {}) {
  const sync = createSyncRedux(engine, options);
  const store = createStore({ [at]: sync.reducer, ...reducers }, [sync.middleware]);
  const todos = () => sync.selectors('todos').selectAll(store.getState());
  return { sync, store, todos };
}

/** Storage whose transactions can be made to wait or fail. */
function slowStorage() {
  const inner = memoryStorage();
  const control = { gate: null, fail: false };
  return {
    control,
    ...inner,
    async transaction(fn) {
      if (control.gate) await control.gate;
      if (control.fail) throw new Error('disk full');
      return inner.transaction(fn);
    },
  };
}
const gate = () => {
  let open;
  const promise = new Promise((r) => (open = r));
  return Object.assign(promise, { open });
};

test('start() loads stored records, and only then says hydrated', async () => {
  const { engine } = world();
  const storage = memoryStorage();
  const first = engine({ storage });
  await first.open();
  await first.batch(Array.from({ length: 2500 }, (_, n) => ({ kind: 'put', collection: 'todos', record: { n } })));

  const { sync, store, todos } = connect(engine({ storage }));
  assert.equal(sync.selectHydrated(store.getState()), false);
  await sync.start(store);
  assert.equal(sync.selectHydrated(store.getState()), true);
  assert.equal(todos().length, 2500);
  assert.deepEqual(todos().slice(0, 3).map((t) => t.n), [0, 1, 2], 'in creation order');
  assert.equal(store.log.filter(isSyncChange('todos')).length, 1, 'one action, not one per page or record');
  assert.equal(sync.selectStatus(store.getState()).pending, 2500);
});

test('a write shows at once and resolves once stored', async () => {
  const { engine } = world();
  const storage = slowStorage();
  const { sync, store, todos } = connect(engine({ storage }));
  await sync.start(store);
  const wait = (storage.control.gate = gate());
  let stored = false;
  const promise = store.dispatch(sync.actions.put('todos', { title: 'milk' })).then((t) => ((stored = true), t));
  assert.deepEqual(strip(todos()), [{ title: 'milk' }], 'in the same tick');
  const { id } = todos()[0];
  store.dispatch(sync.actions.patch('todos', id, { done: true }));
  assert.deepEqual(todos(), [{ id, title: 'milk', done: true }]);
  await tick();
  assert.equal(stored, false);
  wait.open();
  assert.deepEqual(await promise, { id, title: 'milk' });
  await tick();
  assert.deepEqual(todos(), [{ id, title: 'milk', done: true }]);
  const { open, base } = store.getState().syncline;
  assert.deepEqual([open, base], [[], {}], 'nothing left behind');
});

test('a write that cannot be stored is undone and reported', async () => {
  const { engine, server } = world();
  const storage = slowStorage();
  const { sync, store, todos } = connect(engine({ storage }));
  await sync.start(store);
  const { id } = await store.dispatch(sync.actions.put('todos', { title: 'a', n: 1 }));
  await sync.engine.sync();
  await server.write([{ kind: 'patch', collection: 'todos', id, fields: { n: 2 } }]);
  await sync.engine.sync();
  storage.control.fail = true;
  const lost = store.dispatch(sync.actions.patch('todos', id, { title: 'lost' }));
  assert.equal(todos()[0].title, 'lost');
  await assert.rejects(lost, /disk full/);
  assert.deepEqual(todos(), [{ id, title: 'a', n: 2 }]);
  const failure = store.log.find(isSyncWriteFailed);
  assert.deepEqual(failure.payload.error, { code: 'ERROR', message: 'disk full' });
});

test('a remote change that arrives during a write is kept under it', async () => {
  const { engine } = world();
  const { sync, store } = connect(engine());
  await sync.start(store);
  const { id } = await store.dispatch(sync.actions.put('todos', { title: 'a', n: 1 }));
  const meta = { syncline: 'syncline' };
  // Straight to the reducer, to fix the order: open write, remote change, then the write fails.
  let { syncline: state } = store.getState();
  const reduce = (action) => (state = sync.reducer(state, action));
  reduce({ type: 'syncline/write', payload: { writes: [{ kind: 'patch', collection: 'todos', id, fields: { title: 'mine' } }] }, meta: { ...meta, requestId: 'x', optimistic: true } });
  reduce({ type: 'syncline/changed', payload: { collection: 'todos', upserted: [{ id, title: 'theirs', n: 2 }], removed: [] }, meta });
  assert.deepEqual(state.collections.todos.entities[id], { id, title: 'mine', n: 2 });
  reduce({ type: 'syncline/settled', payload: { requestId: 'x', error: { code: 'ERROR', message: '' } }, meta });
  assert.deepEqual(state.collections.todos.entities[id], { id, title: 'theirs', n: 2 });
});

test('a change the server refuses is undone and reported', async () => {
  const { engine } = world({ server: { validate: (op) => (op.fields.title === 'bad' ? 'bad title' : null) } });
  const { sync, store, todos } = connect(engine());
  await sync.start(store);
  const { id } = await store.dispatch(sync.actions.put('todos', { title: 'good' }));
  await sync.engine.sync();
  await store.dispatch(sync.actions.patch('todos', id, { title: 'bad' }));
  assert.equal(todos()[0].title, 'bad');
  await sync.engine.sync();
  assert.equal(todos()[0].title, 'good');
  assert.deepEqual(store.log.find(isSyncRejected).payload, { collection: 'todos', recordId: id, kind: 'patch', fields: { title: 'bad' }, code: 'VALIDATION', message: 'bad title' });
});

test('conflicts are in the store until dismissed, also after a restart', async () => {
  const { engine, server } = world({ server: { collections: { todos: { conflict: 'manual' } } }, collections: { todos: {} } });
  const storage = memoryStorage();
  const a = connect(engine({ storage }));
  await a.sync.start(a.store);
  const { id } = await a.store.dispatch(a.sync.actions.put('todos', { title: 'v1' }));
  await a.sync.engine.sync();
  await server.write([{ kind: 'patch', collection: 'todos', id, fields: { title: 'server' } }]);
  await a.store.dispatch(a.sync.actions.patch('todos', id, { title: 'mine' }));
  await a.sync.engine.sync();
  assert.ok(a.store.log.some(isSyncConflict));
  assert.equal(a.sync.selectConflicts(a.store.getState()).length, 1);
  assert.equal(a.todos()[0].title, 'server');

  const b = connect(engine({ storage }));
  await b.sync.start(b.store);
  const [conflict] = b.sync.selectConflicts(b.store.getState());
  assert.equal(conflict.op.fields.title, 'mine');
  await b.store.dispatch(b.sync.actions.dismissConflict(conflict.id));
  assert.deepEqual(b.sync.selectConflicts(b.store.getState()), []);
  assert.deepEqual(await b.sync.engine.conflicts(), []);
});

test('nothing re-renders without a reason: references stay the same', async () => {
  const { engine } = world();
  const { sync, store, todos } = connect(engine());
  await sync.start(store);
  const a = await store.dispatch(sync.actions.put('todos', { n: 1 }));
  const b = await store.dispatch(sync.actions.put('todos', { n: 2 }));
  const before = { all: todos(), ids: sync.selectors('todos').selectIds(store.getState()), b: sync.selectors('todos').selectById(store.getState(), b.id) };
  await store.dispatch(sync.actions.put('notes', { text: 'x' }));
  await sync.engine.sync(); // the server confirms what is already shown
  assert.equal(todos(), before.all);
  await store.dispatch(sync.actions.patch('todos', a.id, { n: 5 }));
  assert.notEqual(todos(), before.all);
  assert.equal(sync.selectors('todos').selectIds(store.getState()), before.ids, 'same records, same ids array');
  assert.equal(sync.selectors('todos').selectById(store.getState(), b.id), before.b, 'other records are untouched');
  assert.equal(sync.selectors('todos'), sync.selectors('todos'));
});

test('a write changes what selectors return once, not once per action', async () => {
  const { engine } = world();
  const { sync, store, todos } = connect(engine());
  await sync.start(store);
  let last = todos();
  let renders = 0;
  store.subscribe(() => {
    if (todos() !== last) renders++;
    last = todos();
  });
  const { id } = await store.dispatch(sync.actions.put('todos', { n: 1 }));
  assert.equal(renders, 1);
  await store.dispatch(sync.actions.patch('todos', id, { n: 2 }));
  assert.equal(renders, 2);
  await store.dispatch(sync.actions.remove('todos', id));
  assert.equal(renders, 3);
});

test('sortComparer keeps order through adds, edits and removals', async () => {
  const { engine } = world();
  const { sync, store, todos } = connect(engine(), { sortComparer: { todos: (a, b) => a.rank - b.rank } });
  await sync.start(store);
  const ranks = () => todos().map((t) => t.rank);
  const made = await store.dispatch(sync.actions.batch([5, 1, 3].map((rank) => ({ kind: 'put', collection: 'todos', record: { rank } }))));
  assert.deepEqual(ranks(), [1, 3, 5]);
  await store.dispatch(sync.actions.patch('todos', made[0].id, { rank: 2 }));
  assert.deepEqual(ranks(), [1, 2, 3]);
  assert.equal(await store.dispatch(sync.actions.remove('todos', made[1].id)), true);
  assert.equal(await store.dispatch(sync.actions.remove('todos', 'missing')), false);
  assert.deepEqual(ranks(), [2, 3]);
});

test('ownSlices and mirror: false decide what reaches the store', async () => {
  const { engine } = world({ collections: { todos: {}, notes: { mirror: false } } });
  const storage = memoryStorage();
  const seed = engine({ storage });
  await seed.open();
  await seed.put('todos', { id: 't1', title: 'stored' });
  await seed.put('notes', { id: 'n1' });
  const mine = (state = {}, action) => {
    if (!isSyncChange('todos')(action)) return state;
    const next = { ...state };
    for (const r of action.payload.upserted) next[r.id] = r.title;
    for (const id of action.payload.removed) delete next[id];
    return next;
  };
  const { sync, store } = connect(engine({ storage }), { ownSlices: ['todos'] }, { reducers: { mine } });
  await sync.start(store);
  assert.deepEqual(store.getState().mine, { t1: 'stored' });
  await store.dispatch(sync.actions.patch('todos', 't1', { title: 'edited' }));
  await store.dispatch(sync.actions.put('notes', { id: 'n2' }));
  assert.deepEqual(store.getState().mine, { t1: 'edited' });
  assert.deepEqual(store.getState().syncline.collections, {});
  assert.ok(!store.log.some(isSyncChange('notes')));
  assert.throws(() => sync.selectors('todos'), /not in the store/);
  assert.throws(() => createSyncRedux(sync.engine, { ownSlices: ['nope'] }), /unknown collection "nope"/);
});

test('optimistic: false shows a write once it is stored', async () => {
  const { engine } = world();
  const { sync, store, todos } = connect(engine(), { optimistic: false });
  await sync.start(store);
  const promise = store.dispatch(sync.actions.put('todos', { n: 1 }));
  assert.equal(todos().length, 0);
  await promise;
  assert.equal(todos().length, 1);
});

test('two bindings share a store without mixing, at any place in the state', async () => {
  const { engine } = world();
  const work = createSyncRedux(engine(), { name: 'work' });
  const home = createSyncRedux(engine(), { name: 'home', selectState: (s) => s.nested.home });
  const store = createStore({ work: work.reducer, nested: (s = {}, a) => ({ home: home.reducer(s.home, a) }) }, [work.middleware, home.middleware]);
  await Promise.all([work.start(store), home.start(store)]);
  await store.dispatch(work.actions.put('todos', { at: 'work' }));
  await store.dispatch(home.actions.put('todos', { at: 'home' }));
  assert.deepEqual(strip(work.selectors('todos').selectAll(store.getState())), [{ at: 'work' }]);
  assert.deepEqual(strip(home.selectors('todos').selectAll(store.getState())), [{ at: 'home' }]);
  assert.equal(store.log.filter(isSyncChange('todos', 'home')).length, 1);
  assert.equal(store.log.filter(isSyncChange('todos')).length, 2);
});

test('setup mistakes have clear errors', async () => {
  const { engine } = world();
  const noReducer = createSyncRedux(engine());
  assert.throws(() => noReducer.start(createStore({}, [noReducer.middleware])), /reducer is not in the store/);
  const noMiddleware = createSyncRedux(engine());
  assert.throws(() => noMiddleware.start(createStore({ syncline: noMiddleware.reducer })), /middleware is not in the store/);
  const { sync, store, todos } = connect(engine());
  await assert.rejects(store.dispatch(sync.actions.put('todos', {})), /call sync\.start\(store\)/);
  assert.equal(todos().length, 0);
  await sync.start(store);
  await assert.rejects(store.dispatch(sync.actions.put('nope', {})), (e) => e.code === 'INVALID');
  await assert.rejects(store.dispatch(sync.actions.patch('todos', 'missing', { a: 1 })), (e) => e.code === 'NOT_FOUND');
});

test('a write right after start() waits for storage to open', async () => {
  const { engine } = world();
  const { sync, store, todos } = connect(engine());
  const started = sync.start(store);
  assert.equal(sync.start(store), started, 'starting twice is harmless');
  const todo = await store.dispatch(sync.actions.put('todos', { n: 1 }));
  await started;
  assert.deepEqual(todos(), [todo]);
});

test('start() can be tried again after storage fails to open', async () => {
  const { engine } = world();
  const inner = memoryStorage();
  let broken = true;
  const storage = { ...inner, open: async () => { if (broken) throw new Error('locked'); return inner.open(); } };
  const { sync, store } = connect(engine({ storage }));
  await assert.rejects(sync.start(store), /locked/);
  broken = false;
  await sync.start(store);
  assert.ok(sync.selectHydrated(store.getState()));
});

test('changes made while records load are not overwritten by what was read before', async () => {
  const { engine } = world();
  const storage = memoryStorage();
  const seed = engine({ storage });
  await seed.open();
  await seed.batch(['a', 'b', 'c'].map((id) => ({ kind: 'put', collection: 'todos', record: { id, n: 0 } })));
  const e = engine({ storage });
  const { sync, store, todos } = connect(e);
  // After the records are read and before they reach the store, one changes and one goes.
  const list = e.list;
  e.list = async (...args) => {
    const page = await list(...args);
    if (args[0] === 'todos') {
      await e.patch('todos', 'a', { n: 1 });
      await e.remove('todos', 'b');
    }
    return page;
  };
  await sync.start(store, { background: false });
  assert.deepEqual(todos(), [{ id: 'a', n: 1 }, { id: 'c', n: 0 }]);
});

test('stop() detaches the store, and start() catches up, deletions included', async () => {
  const { engine } = world();
  const { sync, store, todos } = connect(engine());
  await sync.start(store);
  const [a] = await store.dispatch(sync.actions.batch([1, 2].map((n) => ({ kind: 'put', collection: 'todos', record: { n } }))));
  sync.stop();
  await sync.engine.remove('todos', a.id);
  await sync.engine.put('todos', { n: 3 });
  assert.deepEqual(todos().map((t) => t.n), [1, 2]);
  await assert.rejects(store.dispatch(sync.actions.put('todos', { n: 4 })), /call sync\.start/);
  await sync.start(store);
  assert.deepEqual(todos().map((t) => t.n), [2, 3]);
});

test('wipe() empties the store and the device', async () => {
  const { engine } = world();
  const { sync, store, todos } = connect(engine());
  await sync.start(store);
  await store.dispatch(sync.actions.put('todos', { n: 1 }));
  await store.dispatch(sync.actions.wipe());
  assert.deepEqual(todos(), []);
  assert.deepEqual(await sync.engine.getAll('todos'), []);
});

test('background: false leaves syncing to the app', async () => {
  const { engine } = world();
  const { sync, store } = connect(engine());
  await sync.start(store, { background: false });
  assert.equal(sync.selectStatus(store.getState()).started, false);
  assert.ok(store.log.some(isSyncHydrated));
});

test('record ids that look like object internals are safe', async () => {
  const { engine, server } = world();
  const { sync, store, todos } = connect(engine());
  await sync.start(store);
  const byId = (id) => sync.selectors('todos').selectById(store.getState(), id);
  assert.equal(byId('constructor'), undefined);
  await server.write(['constructor', '__proto__', '10', '9'].map((id) => ({ kind: 'put', collection: 'todos', id, fields: { title: id } })));
  await sync.engine.sync();
  assert.equal(byId('constructor').title, 'constructor');
  assert.equal(byId('title'), undefined);
  assert.deepEqual(todos().map((t) => t.id), ['10', '9', 'constructor'], 'sorted as strings; __proto__ cannot be a key and is left out');
});

// Many random runs: writes through the store, another client, a disk that fails at random.
test('random runs: the store always ends equal to the device', async () => {
  for (let seed = 1; seed <= 150; seed++) {
    let s = seed;
    const rnd = (n) => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0), (s >>> 8) % n);
    const { engine, server } = world({ server: { validate: () => (rnd(8) === 0 ? 'no' : null) } });
    const storage = slowStorage();
    const { sync, store, todos } = connect(engine({ storage, pullLimit: 2 }), { sortComparer: seed % 2 ? { todos: (a, b) => (a.n ?? 0) - (b.n ?? 0) } : {} });
    await sync.start(store, { background: false });
    const ids = ['a', 'b', 'c'];
    const running = [];
    for (let i = 0; i < 60; i++) {
      const id = ids[rnd(3)];
      const roll = rnd(10);
      const go = (action) => running.push(store.dispatch(action).catch(() => {}));
      if (roll < 2) go(sync.actions.put('todos', { id, n: i }));
      else if (roll < 4) go(sync.actions.patch('todos', id, { [`f${rnd(2)}`]: i }));
      else if (roll < 5) go(sync.actions.remove('todos', id));
      else if (roll < 6) go(sync.actions.batch([{ kind: 'put', collection: 'todos', record: { id, n: i } }, { kind: 'patch', collection: 'todos', id: ids[rnd(3)], fields: { n: -i } }]));
      else if (roll < 7) running.push(server.write([rnd(3) ? { kind: 'put', collection: 'todos', id, fields: { n: i } } : { kind: 'delete', collection: 'todos', id }]));
      else if (roll < 8) running.push(sync.engine.sync());
      else if (roll < 9) storage.control.fail = rnd(3) === 0;
      else await tick();
    }
    await Promise.all(running);
    storage.control.fail = false;
    await sync.engine.sync();
    const device = await sync.engine.getAll('todos');
    const shown = [...todos()].sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.ok(jsonEqual(shown, device), `seed ${seed}: shown ${JSON.stringify(shown)}, stored ${JSON.stringify(device)}`);
    const { open, base } = store.getState().syncline;
    assert.deepEqual([open, base], [[], {}], `seed ${seed}`);
    if (seed % 2) assert.deepEqual(todos().map((t) => t.n ?? 0), todos().map((t) => t.n ?? 0).sort((a, b) => a - b), `seed ${seed}: order`);
  }
});
