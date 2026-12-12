// Connects a sync engine to a Redux store: a reducer, a middleware, action creators and selectors.
// Nothing here imports Redux at run time, so one build works with Redux 4 and 5 (ADR 0017).

import { isSyncError, type ChangeEvent, type ConflictRow, type SyncEngine, type SyncRecord, type SyncStatus, type Write } from '@syncline/core';
import type { Middleware } from 'redux';
import type { AnyAction, WriteAction } from './actions.js';
import { createReducer, type Compare, type EntityState, type SynclineState } from './reducer.js';

/** Your record types by collection: `createSyncRedux<{ todos: Todo }>(engine)`. */
export type CollectionTypes = { [collection: string]: { id: string } };
type Untyped = { [collection: string]: SyncRecord };
type Name<C> = keyof C & string;
/** A new record: the same fields, but the ID is optional. */
export type NewRecord<T> = Omit<T, 'id'> & { id?: string };
/** What a patch may set: any field except the ID. */
export type Changes<T> = Partial<Omit<T, 'id'>>;

export type TypedWrite<C> = {
  [K in Name<C>]:
    | { kind: 'put'; collection: K; record: NewRecord<C[K]> }
    | { kind: 'patch'; collection: K; id: string; fields: Changes<C[K]> }
    | { kind: 'delete'; collection: K; id: string };
}[Name<C>];

export interface SyncReduxOptions<C> {
  /** Where the reducer is mounted, and the prefix of action types. Use two names for two engines in one store. Default `syncline`. */
  name?: string;
  /** Find this binding's state if it is not at `state[name]`. */
  selectState?: (rootState: any) => SynclineState;
  /** Show writes at once, and undo them if storing fails. false: show them once stored. Default true. */
  optimistic?: boolean;
  /** Order of `selectAll` by collection. Default: by id, which for UUIDv7 is creation order. */
  sortComparer?: { [K in Name<C>]?: (a: C[K], b: C[K]) => number };
  /** Collections your own slices hold. Their changes are dispatched (see `isSyncChange`), but this reducer does not store them. */
  ownSlices?: Name<C>[];
}

/** Added to the store's `dispatch`: writes answer with a promise. */
export interface SyncDispatch {
  <Result>(action: WriteAction<Result>): Promise<Result>;
}

export interface CollectionSelectors<T> {
  selectIds(rootState: any): string[];
  selectEntities(rootState: any): { [id: string]: T };
  /** Every record, in order. Returns the same array until something changes. */
  selectAll(rootState: any): T[];
  selectTotal(rootState: any): number;
  selectById(rootState: any, id: string): T | undefined;
}

export interface SyncRedux<C> {
  /** Mount at `state.syncline` (see `name`). Do not persist it: the engine's storage already does. */
  reducer: (state: SynclineState | undefined, action: AnyAction) => SynclineState;
  /** Add with `getDefaultMiddleware().prepend(sync.middleware)`. First in line, so TypeScript knows that writes return promises. */
  middleware: Middleware<SyncDispatch>;
  /**
   * Open the engine, load its records into the store and start syncing. Resolves once loaded.
   * `background: false` loads only, and leaves syncing to your calls of `engine.sync()`.
   */
  start(store: { dispatch: (action: any) => unknown; getState(): unknown }, options?: { background?: boolean }): Promise<void>;
  /** Stop syncing and stop updating the store. Writes fail until `start` is called again. */
  stop(): void;

  /** Dispatch these. The promise settles once the change is stored on the device; syncing it happens later. */
  actions: {
    /** Create or replace a record. Resolves with it, including its new ID. */
    put<K extends Name<C>>(collection: K, record: NewRecord<C[K]>): WriteAction<C[K]>;
    /** Set some fields. Rejects with NOT_FOUND if the record does not exist. */
    patch<K extends Name<C>>(collection: K, id: string, fields: Changes<C[K]>): WriteAction<C[K]>;
    /** Resolves false if there was nothing to delete. */
    remove(collection: Name<C>, id: string): WriteAction<boolean>;
    /** Several changes, stored together or not at all. Resolves with each record, or null for deletes. */
    batch(writes: TypedWrite<C>[]): WriteAction<(C[Name<C>] | null)[]>;
    /** Remove a conflict the app has dealt with. */
    dismissConflict(id: string): WriteAction<void>;
    /** Delete all local data, including unsynced changes. Use on logout. */
    wipe(): WriteAction<void>;
  };

  /** Selectors for one collection. The same object on every call. */
  selectors<K extends Name<C>>(collection: K): CollectionSelectors<C[K]>;
  /** The collection's `{ ids, entities }`, for RTK's `adapter.getSelectors(sync.selectCollection('todos'))`. */
  selectCollection<K extends Name<C>>(collection: K): (rootState: any) => EntityState<C[K]>;
  selectStatus(rootState: any): SyncStatus;
  selectHydrated(rootState: any): boolean;
  selectConflicts(rootState: any): ConflictRow[];

  readonly engine: SyncEngine;
}

export function createSyncRedux<C extends { [K in keyof C]: { id: string } } = Untyped>(engine: SyncEngine, options: SyncReduxOptions<C> = {}): SyncRedux<C> {
  const name = options.name ?? 'syncline';
  const optimistic = options.optimistic !== false;
  const selectState = options.selectState ?? ((root: any) => root[name] as SynclineState);
  const own = new Set<string>(options.ownSlices ?? []);
  for (const c of own) if (!engine.collections[c]) throw new Error(`syncline: ownSlices names an unknown collection "${c}"`);
  const mirrored = Object.keys(engine.collections).filter((c) => !own.has(c) && (engine.collections[c] as { mirror?: boolean }).mirror !== false);
  /** Collections whose changes reach the store. */
  const followed = new Set<string>(mirrored.concat(Array.from(own)));

  const collections: SynclineState['collections'] = {};
  for (const c of mirrored) collections[c] = { ids: [], entities: {} };
  const reducer = createReducer(
    name,
    { hydrated: false, status: engine.status(), conflicts: [], collections, open: [], base: {} },
    (options.sortComparer ?? {}) as { [collection: string]: Compare },
  );

  const action = (kind: string, payload: unknown, meta: object = {}) => ({ type: `${name}/${kind}`, payload, meta: { syncline: name, ...meta } });

  // --- Middleware: turn write actions into engine calls -------------------------------------------

  let installed = false;
  let lastRequest = 0;
  /** Settles when the engine is open. null: start() has not been called. */
  let opened: Promise<void> | null = null;

  async function afterOpen<T>(fn: () => Promise<T>): Promise<T> {
    if (!opened) throw new Error('syncline: call sync.start(store) before writing');
    await opened;
    return fn();
  }

  function perform(single: boolean, writes: Write[]): Promise<unknown> {
    const w = writes[0] as Write;
    if (!single) return engine.batch(writes);
    if (w.kind === 'put') return engine.put(w.collection, w.record);
    return w.kind === 'patch' ? engine.patch(w.collection, w.id, w.fields) : engine.remove(w.collection, w.id);
  }

  const middleware: Middleware<SyncDispatch> = ({ dispatch }) => {
    installed = true;
    const send = dispatch as (a: unknown) => unknown;

    async function write(next: (a: any) => unknown, { type, payload, meta }: WriteAction) {
      // IDs are chosen here, so the store can show a new record before it is stored.
      const writes = payload.writes.map((w): Write => (w.kind === 'put' && w.record.id === undefined ? { ...w, record: { ...w.record, id: engine.createId(w.collection) } } : w));
      const requestId = `${++lastRequest}`;
      next({ type, payload: { writes }, meta: { ...meta, requestId, optimistic } });
      try {
        const result = await afterOpen(() => perform(meta.single, writes));
        send(action('settled', { requestId }));
        return result;
      } catch (err) {
        send(action('settled', { requestId, error: { code: isSyncError(err) ? err.code : 'ERROR', message: err instanceof Error ? err.message : String(err) } }));
        throw err;
      }
    }

    return (next) => (a) => {
      if (!a || !a.meta || a.meta.syncline !== name) return next(a);
      switch (a.type) {
        case `${name}/write`:
          return write(next, a as WriteAction);
        case `${name}/dismissConflict`:
          next(a);
          return afterOpen(() => engine.dismissConflict(a.payload.id)).then(() => void send(action('conflictDismissed', a.payload)));
        case `${name}/wipe`:
          next(a);
          return afterOpen(() => engine.wipe()).then(() => void send(action('wiped', undefined)));
        default:
          return next(a);
      }
    };
  };

  // --- Store updates: turn engine events into actions ---------------------------------------------

  let unsubscribe: (() => void)[] = [];
  let starting: Promise<void> | null = null;

  async function load(store: { getState(): unknown }, send: (a: unknown) => unknown) {
    // Records that change while we read them: the event is newer than the page, so it wins.
    const newer = new Map<string, Set<string>>();
    const follow = (e: ChangeEvent) => {
      if (!followed.has(e.collection)) return;
      const ids = newer.get(e.collection);
      if (ids) {
        for (const r of e.upserted) ids.add(r.id);
        for (const id of e.removed) ids.add(id);
      }
      send(action('changed', { collection: e.collection, upserted: e.upserted, removed: e.removed }, { source: e.source }));
    };
    unsubscribe = [
      engine.on('changed', follow),
      engine.on('status', (status) => send(action('status', status))),
      engine.on('conflict', (row) => send(action('conflict', row))),
      engine.on('rejected', ({ op, code, message }) =>
        send(action('rejected', { collection: op.collection, recordId: op.recordId, kind: op.kind, ...(op.fields ? { fields: op.fields } : {}), code, message })),
      ),
    ];
    const listening = unsubscribe;
    for (const collection of followed) {
      const ids = new Set<string>();
      newer.set(collection, ids);
      const records: SyncRecord[] = [];
      for (let after: string | undefined; ; ) {
        const page = await engine.list(collection, { limit: 1000, ...(after === undefined ? {} : { after }) });
        for (const r of page) records.push(r);
        if (page.length < 1000) break;
        after = (page[page.length - 1] as SyncRecord).id;
      }
      if (unsubscribe !== listening) return; // stopped meanwhile
      const upserted = records.filter((r) => !ids.has(r.id));
      newer.delete(collection);
      // Left over from before a stop(): records that are gone from storage now.
      const stored = new Set(records.map((r) => r.id));
      const inStore = collections[collection] ? selectCollection(collection)(store.getState()).ids : [];
      const removed = inStore.filter((id) => !stored.has(id) && !ids.has(id));
      if (upserted.length || removed.length) send(action('changed', { collection, upserted, removed }, { source: 'storage' }));
    }
    const conflicts = await engine.conflicts();
    if (unsubscribe !== listening) return;
    send(action('status', engine.status()));
    send(action('hydrated', { conflicts }));
  }

  function stop() {
    for (const off of unsubscribe) off();
    unsubscribe = [];
    starting = opened = null;
    engine.stop();
  }

  // --- Selectors ----------------------------------------------------------------------------------

  const cache = new Map<string, CollectionSelectors<SyncRecord>>();
  const arrays = new WeakMap<EntityState, SyncRecord[]>();

  function selectCollection(collection: string): (root: any) => EntityState {
    if (!collections[collection]) throw new Error(`syncline: "${collection}" is not in the store (unknown, mirror: false, or in ownSlices)`);
    return (root) => selectState(root).collections[collection] as EntityState;
  }

  function selectors(collection: string): CollectionSelectors<SyncRecord> {
    let s = cache.get(collection);
    if (s) return s;
    const select = selectCollection(collection);
    s = {
      selectIds: (root) => select(root).ids,
      selectEntities: (root) => select(root).entities,
      selectAll(root) {
        const state = select(root);
        let all = arrays.get(state);
        if (!all) arrays.set(state, (all = state.ids.map((id) => state.entities[id] as SyncRecord)));
        return all;
      },
      selectTotal: (root) => select(root).ids.length,
      selectById(root, id) {
        const { entities } = select(root);
        return Object.prototype.hasOwnProperty.call(entities, id) ? entities[id] : undefined;
      },
    };
    cache.set(collection, s);
    return s;
  }

  const writeAction = (single: boolean, writes: Write[]) => action('write', { writes }, { kind: 'write', single });

  const binding = {
    reducer,
    middleware,
    start(store: { dispatch: (action: any) => unknown; getState(): unknown }, { background = true }: { background?: boolean } = {}) {
      if (starting) return starting;
      const state = selectState(store.getState()) as SynclineState | undefined;
      if (!state || !state.collections) throw new Error(`syncline: the reducer is not in the store. Add "${name}: sync.reducer" to configureStore, or pass selectState`);
      if (!installed) throw new Error('syncline: the middleware is not in the store. Add getDefaultMiddleware().prepend(sync.middleware) to configureStore');
      const open = (opened = engine.open());
      const run = open.then(async () => {
        if (starting !== run) return; // stopped meanwhile
        const loading = load(store, store.dispatch);
        if (background) engine.start();
        await loading;
      });
      starting = run;
      run.catch(() => {
        if (starting === run) stop(); // so start() can be tried again
      });
      return run;
    },
    stop,
    actions: {
      put: (collection: string, record: object) => writeAction(true, [{ kind: 'put', collection, record: record as SyncRecord }]),
      patch: (collection: string, id: string, fields: object) => writeAction(true, [{ kind: 'patch', collection, id, fields: fields as SyncRecord }]),
      remove: (collection: string, id: string) => writeAction(true, [{ kind: 'delete', collection, id }]),
      batch: (writes: unknown) => writeAction(false, writes as Write[]),
      dismissConflict: (id: string) => action('dismissConflict', { id }),
      wipe: () => action('wipe', undefined),
    },
    selectors,
    selectCollection,
    selectStatus: (root: any) => selectState(root).status,
    selectHydrated: (root: any) => selectState(root).hydrated,
    selectConflicts: (root: any) => selectState(root).conflicts,
    engine,
  };
  // The implementation works on untyped records; SyncRedux<C> adds the app's types.
  return binding as unknown as SyncRedux<C>;
}
