// Compile-time checks: the binding's types work with this version of Redux Toolkit.
// Nothing here runs; `tsc` fails if a line is wrong, or if a @ts-expect-error is not an error.
import { configureStore, createEntityAdapter, createListenerMiddleware, createSlice } from '@reduxjs/toolkit';
import { createSyncEngine, memoryStorage, type SyncRecord, type Transport } from '@syncline/core';
import { createSyncRedux, isSyncChange, isSyncRejected } from '@syncline/redux';

interface Todo {
  id: string;
  title: string;
  done: boolean;
  due?: string;
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <A, B>(_: Equal<A, B>) => undefined;

const engine = createSyncEngine({ storage: memoryStorage(), transport: {} as Transport, collections: { todos: {}, notes: {} }, schemaVersion: 1 });
const sync = createSyncRedux<{ todos: Todo; notes: { id: string; text: string } }>(engine, { sortComparer: { todos: (a, b) => a.title.localeCompare(b.title) } });

const adapter = createEntityAdapter<Todo>();
const slice = createSlice({
  name: 'mine',
  initialState: adapter.getInitialState({ filter: 'all' }),
  reducers: {},
  extraReducers: (b) => {
    b.addMatcher(isSyncChange('todos'), (state, { payload }) => {
      adapter.upsertMany(state, payload.upserted as unknown as Todo[]);
      adapter.removeMany(state, payload.removed);
    });
  },
});
const listeners = createListenerMiddleware();
listeners.startListening({ matcher: isSyncRejected, effect: (action) => void same<typeof action.payload.code, string>(true) });

const store = configureStore({
  reducer: { syncline: sync.reducer, mine: slice.reducer },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().prepend(listeners.middleware, sync.middleware),
});
type RootState = ReturnType<typeof store.getState>;

export async function check(dispatch: typeof store.dispatch, state: RootState) {
  const put = dispatch(sync.actions.put('todos', { title: 'x', done: false }));
  same<typeof put, Promise<Todo>>(true);
  const removed = await dispatch(sync.actions.remove('notes', 'id'));
  same<typeof removed, boolean>(true);
  dispatch(sync.actions.patch('todos', 'id', { done: true }));
  dispatch(sync.actions.batch([{ kind: 'put', collection: 'notes', record: { text: 'x' } }, { kind: 'patch', collection: 'todos', id: 'a', fields: { done: true } }]));
  const plain = dispatch({ type: 'other' });
  same<typeof plain.type, string>(true);
  same<ReturnType<ReturnType<typeof sync.selectors<'todos'>>['selectAll']>, Todo[]>(true);
  adapter.getSelectors(sync.selectCollection('todos')).selectAll(state);

  // @ts-expect-error unknown collection
  sync.actions.put('nope', {});
  // @ts-expect-error missing field
  sync.actions.put('todos', { title: 'x' });
  // @ts-expect-error wrong type
  sync.actions.patch('todos', 'id', { done: 'yes' });
  // @ts-expect-error the id cannot change
  sync.actions.patch('todos', 'id', { id: 'other' });
  // @ts-expect-error fields of another collection
  sync.actions.batch([{ kind: 'put', collection: 'notes', record: { title: 'x', done: true } }]);

  // Without types, records are plain JSON objects.
  const loose = createSyncRedux(engine);
  same<ReturnType<ReturnType<typeof loose.selectors>['selectAll']>, SyncRecord[]>(true);
  loose.actions.put('anything', { any: ['json'] });
}
