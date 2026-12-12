# @syncline/redux

Offline-first data in your Redux store. Works with Redux Toolkit 1.9 and 2.x (Redux 4 and 5), and adds no dependencies.

> Not published yet. See the [engineering plan](../../docs/ENGINEERING.md) for the design and roadmap.

## Setup

```ts
import { configureStore } from '@reduxjs/toolkit';
import { createSyncEngine, fetchTransport, memoryStorage } from '@syncline/core';
import { createSyncRedux } from '@syncline/redux';

const engine = createSyncEngine({
  storage: memoryStorage(), // lost on restart; persistent adapters are coming
  transport: fetchTransport({ url: 'https://api.example.com/sync', getHeaders: () => ({ authorization: `Bearer ${token}` }) }),
  collections: { todos: {} },
  schemaVersion: 1,
});

export const sync = createSyncRedux<{ todos: Todo }>(engine);

export const store = configureStore({
  reducer: { syncline: sync.reducer },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().prepend(sync.middleware),
});

sync.start(store);
```

Use `prepend`, not `concat`: otherwise TypeScript does not know that writes return promises. Do not put `syncline` in redux-persist: the engine stores the data itself.

## Use

```ts
// Write. The store updates at once; the promise resolves when the change is saved on the device.
const todo = await dispatch(sync.actions.put('todos', { title: 'Buy milk', done: false }));
dispatch(sync.actions.patch('todos', todo.id, { done: true }));
dispatch(sync.actions.remove('todos', todo.id));

// Read.
const todos = useSelector(sync.selectors('todos').selectAll);
const { online, pending } = useSelector(sync.selectStatus);
const ready = useSelector(sync.selectHydrated);
```

The promise says the change is safe on the device, not that the server has it. If the server refuses it later, the change is undone and you get an action:

```ts
startListening({ matcher: isSyncRejected, effect: ({ payload }) => toast(payload.message) });
```

## Make it yours

| You want | Use |
|---|---|
| Keep a slice you already have | `ownSlices: ['todos']` and `isSyncChange('todos')` in its `extraReducers` |
| Your own order | `sortComparer: { todos: (a, b) => a.rank - b.rank }` |
| Show writes only once saved | `optimistic: false` |
| Keep a large collection out of Redux | `mirror: false` in the engine's `collections`, then `engine.list()` |
| Mount the reducer elsewhere | `selectState: (root) => root.data.syncline` |
| Two backends in one store | Two bindings with different `name`s |
| RTK's adapter selectors | `adapter.getSelectors(sync.selectCollection('todos'))` |
| Several changes at once | `sync.actions.batch([...])`: all are saved, or none |
| Decide when to sync | `sync.start(store, { background: false })` and `engine.sync()` |
| Conflicts to resolve by hand | `sync.selectConflicts`, `isSyncConflict`, `sync.actions.dismissConflict(id)` |
| Log out | `sync.actions.wipe()` deletes all local data, unsynced changes included |

Each change costs time in proportion to the records in its collection: about 2 ms for 10,000 on a laptop. Beyond that, use `mirror: false`.
