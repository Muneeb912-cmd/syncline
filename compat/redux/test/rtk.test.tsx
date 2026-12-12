// The binding in a real store, with the checks RTK turns on in development.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configureStore, createEntityAdapter, createListenerMiddleware, createSlice } from '@reduxjs/toolkit';
import { createSyncEngine, memoryStorage, type Transport } from '@syncline/core';
import { createSyncRedux, isSyncChange, isSyncRejected } from '@syncline/redux';
import { createFetchHandler, createSyncServer } from '@syncline/server';
import { Provider } from 'react-redux';
import { renderToString } from 'react-dom/server';

type Todo = { id: string; title: string; done: boolean };

/** RTK reports broken rules with console.error: collect them. */
function watchConsole(t: { after(fn: () => void): void }) {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(' '));
  t.after(() => void (console.error = original));
  return errors;
}

const makeServer = () =>
  createSyncServer({ collections: { todos: {} }, validate: (op) => ((op.fields as { title?: string }).title === 'bad' ? 'bad title' : null) });

test("works with RTK's serializability and immutability checks, listeners and own slices", async (t) => {
  const errors = watchConsole(t);
  const server = makeServer();
  const transport = { push: async (r: unknown) => (await server.push(r, { userId: 'u' })).body, pull: async (r: unknown) => (await server.pull(r, { userId: 'u' })).body } as Transport;
  const engine = () => createSyncEngine({ storage: memoryStorage(), transport, collections: { todos: {} }, schemaVersion: 1, pollIntervalMs: 0 });

  const sync = createSyncRedux<{ todos: Todo }>(engine());
  const rejected: string[] = [];
  const listeners = createListenerMiddleware();
  listeners.startListening({ matcher: isSyncRejected, effect: (action) => void rejected.push(action.payload.message) });

  const adapter = createEntityAdapter<Todo>();
  const mine = createSlice({
    name: 'mine',
    initialState: adapter.getInitialState({ filter: 'all' }),
    reducers: {},
    extraReducers: (b) => {
      b.addMatcher(isSyncChange('todos'), (state, { payload }) => {
        adapter.upsertMany(state, payload.upserted as Todo[]);
        adapter.removeMany(state, payload.removed);
      });
    },
  });
  const store = configureStore({
    reducer: { syncline: sync.reducer, mine: mine.reducer },
    middleware: (d) => d().prepend(listeners.middleware, sync.middleware),
  });
  t.after(() => sync.stop());
  await sync.start(store, { background: false });

  const todo = await store.dispatch(sync.actions.put('todos', { title: 'milk', done: false }));
  await sync.engine.sync();
  await store.dispatch(sync.actions.patch('todos', todo.id, { title: 'bad' }));
  await sync.engine.sync();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(rejected, ['bad title']);
  assert.deepEqual(sync.selectors('todos').selectAll(store.getState()), [{ id: todo.id, title: 'milk', done: false }]);
  assert.deepEqual(adapter.getSelectors().selectAll(store.getState().mine), [todo]);
  assert.deepEqual(adapter.getSelectors(sync.selectCollection('todos')).selectAll(store.getState()), [todo]);
  assert.deepEqual(errors, []);
});

test('the example app: works offline, then syncs, with its components unchanged', async (t) => {
  const errors = watchConsole(t);
  const server = makeServer();
  const handler = createFetchHandler<Request, Response>(server, { authenticate: () => ({ userId: 'u' }) });
  let online = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (!online) throw new TypeError('Network request failed');
    return handler(new Request(url, init));
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = realFetch));

  const before = { ...(await import('../../../examples/redux-todo/before/store.js')), ...(await import('../../../examples/redux-todo/before/todosSlice.js')), ...(await import('../../../examples/redux-todo/before/App.js')) };
  const after = { ...(await import('../../../examples/redux-todo/after/store.js')), ...(await import('../../../examples/redux-todo/after/todosSlice.js')), ...(await import('../../../examples/redux-todo/after/App.js')) };
  const { sync } = await import('../../../examples/redux-todo/after/sync.js');
  t.after(() => sync.stop());
  await sync.start(after.store);

  before.store.dispatch(before.added('milk'));
  await after.store.dispatch(after.added('milk'));
  const html = () => renderToString(<Provider store={after.store}><after.App /></Provider>);
  assert.equal(html(), renderToString(<Provider store={before.store}><before.App /></Provider>), 'same screen as before');
  assert.match(html(), /milk/);

  await sync.engine.sync();
  assert.equal(sync.selectStatus(after.store.getState()).online, false);
  assert.equal(sync.selectStatus(after.store.getState()).pending, 1);
  online = true;
  sync.engine.setOnline(true);
  assert.equal((await sync.engine.sync()).ok, true);
  const [record] = await server.records();
  assert.deepEqual(record?.fields, { title: 'milk', done: false });

  await server.write([{ kind: 'patch', collection: 'todos', id: record!.id, fields: { title: 'oat milk' } }]);
  await sync.engine.sync();
  assert.match(html(), /oat milk/);
  const [todo] = after.selectTodos(after.store.getState());
  await after.store.dispatch(after.toggled(todo!));
  assert.equal(after.selectTodos(after.store.getState())[0]!.done, true);
  await after.store.dispatch(after.removed(todo!.id));
  assert.doesNotMatch(html(), /milk/);
  assert.deepEqual(errors, []);
});
