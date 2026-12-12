// Storage adapter contract (ENGINEERING.md §9) and the in-memory adapter.
//
// The engine keeps four kinds of data per database:
// - records: the view the app reads (server state with pending ops applied)
// - shadows: the last confirmed server copy, only for records that have pending ops
// - ops:     the outbox, in seq order
// - meta:    small string values (client id, cursor, clock, ...)
// plus conflicts waiting for the app (manual policy).
//
// Every method of StorageTx runs inside one transaction. A transaction either commits all its
// writes or none of them: this is what makes the engine crash-safe.

import type { Fields, Op } from './types.js';
import { cloneJson } from './validate.js';

export interface RecordRow {
  id: string;
  fields: Fields;
  /** Server version of the confirmed copy this view is based on, or null if the server never confirmed it. */
  version: string | null;
}

export interface ShadowRow {
  id: string;
  /** null: the record does not exist on the server (never created, or deleted). */
  fields: Fields | null;
  version: string | null;
}

export interface OpRow extends Op {
  /** True once the op has been sent at least once. Sent ops are never compacted (spec §4.2). */
  sent: boolean;
}

export interface ConflictRow {
  /** The opId of the operation that conflicted. */
  id: string;
  collection: string;
  recordId: string;
  op: Op;
  /** The server's state when the conflict happened. */
  server: { version: string | null; deleted: boolean; fields?: Fields };
  /** Wall-clock milliseconds when the conflict was stored. */
  at: number;
}

/** A page of rows in id order. Pass the last id of one page as `after` to get the next. */
export interface PageOptions {
  after?: string;
  limit?: number;
}

export interface StorageTx {
  getRecord(collection: string, id: string): Promise<RecordRow | null>;
  /** The rows that exist among `ids`, in any order. One query: the engine reads a page at a time. */
  getRecords(collection: string, ids: string[]): Promise<RecordRow[]>;
  /** Rows in ascending id order (plain string comparison), after `page.after`, at most `page.limit`. */
  listRecords(collection: string, page?: PageOptions): Promise<RecordRow[]>;
  putRecord(collection: string, row: RecordRow): Promise<void>;
  deleteRecord(collection: string, id: string): Promise<void>;

  getShadow(collection: string, id: string): Promise<ShadowRow | null>;
  /** The shadows that exist among `ids`, in any order. */
  getShadows(collection: string, ids: string[]): Promise<ShadowRow[]>;
  /** Ids of every record that has a shadow, in one collection. */
  listShadowIds(collection: string): Promise<string[]>;
  putShadow(collection: string, row: ShadowRow): Promise<void>;
  deleteShadow(collection: string, id: string): Promise<void>;

  /** Outbox ops in ascending seq, at most `limit` (all if omitted). */
  listOps(limit?: number): Promise<OpRow[]>;
  /** Outbox ops for one record, in ascending seq. */
  listRecordOps(collection: string, recordId: string): Promise<OpRow[]>;
  /** Insert an op, or replace the op with the same opId. */
  putOp(op: OpRow): Promise<void>;
  deleteOp(opId: string): Promise<void>;
  countOps(): Promise<number>;

  listConflicts(): Promise<ConflictRow[]>;
  putConflict(row: ConflictRow): Promise<void>;
  deleteConflict(id: string): Promise<void>;

  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;

  /** Delete everything: records, shadows, ops, conflicts and meta. */
  clear(): Promise<void>;
}

export interface StorageAdapter {
  open(): Promise<void>;
  /**
   * Run `fn` in one all-or-nothing transaction. If `fn` throws or the process dies before the
   * returned promise settles, nothing it wrote is kept. Transactions do not overlap.
   */
  transaction<T>(fn: (tx: StorageTx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// In-memory adapter: for tests, server-side rendering and prototypes. Data lives in the adapter
// object, so a new engine on the same adapter sees the old data (that is how tests model a crash).

const DELETED = { deleted: true } as const;
type Slot<T> = T | typeof DELETED;

class Table<T> {
  readonly rows = new Map<string, T>();
}

interface MemoryState {
  records: Table<RecordRow>;
  shadows: Table<ShadowRow>;
  ops: Table<OpRow>;
  conflicts: Table<ConflictRow>;
  meta: Table<string>;
  /** opIds by record, so finding a record's pending ops does not scan the outbox. */
  opsByRecord: Map<string, Set<string>>;
  /** Sorted record ids by collection, built when a page is read and dropped when ids change. */
  sortedIds: Map<string, string[]>;
}

const TABLES = ['records', 'shadows', 'ops', 'conflicts', 'meta'] as const;
type TableName = (typeof TABLES)[number];

const key = (collection: string, id: string) => `${collection}\u0000${id}`;

function clone<T>(value: T): T {
  return typeof value === 'string' ? value : (cloneJson(value as never) as T);
}

export function memoryStorage(): StorageAdapter {
  const state: MemoryState = {
    records: new Table(),
    shadows: new Table(),
    ops: new Table(),
    conflicts: new Table(),
    meta: new Table(),
    opsByRecord: new Map(),
    sortedIds: new Map(),
  };
  let queue: Promise<unknown> = Promise.resolve();
  let opened = false;

  function run<T>(fn: (tx: StorageTx) => Promise<T>): Promise<T> {
    // Writes go to an overlay and reach `state` only when fn resolves.
    const overlay: { [K in TableName]: Map<string, Slot<unknown>> } = {
      records: new Map(), shadows: new Map(), ops: new Map(), conflicts: new Map(), meta: new Map(),
    };
    let cleared = false;
    let done = false;
    const checkActive = () => {
      if (done) throw new Error('memoryStorage: transaction already finished');
    };

    function read<T>(table: TableName, k: string): T | null {
      checkActive();
      const o = overlay[table].get(k);
      if (o !== undefined) return o === DELETED ? null : (clone(o) as T);
      if (cleared) return null;
      const v = (state[table] as Table<unknown>).rows.get(k);
      return v === undefined ? null : (clone(v) as T);
    }
    function write(table: TableName, k: string, value: unknown) {
      checkActive();
      overlay[table].set(k, value === DELETED ? DELETED : clone(value));
    }
    /** Every row of a table, not cloned: clone what goes to the caller. */
    function all<T>(table: TableName, prefix = ''): T[] {
      checkActive();
      const rows = new Map<string, unknown>(cleared ? [] : (state[table] as Table<unknown>).rows);
      for (const [k, v] of overlay[table]) {
        if (v === DELETED) rows.delete(k);
        else rows.set(k, v);
      }
      const out: T[] = [];
      for (const [k, v] of rows) if (k.startsWith(prefix)) out.push(v as T);
      return out;
    }
    const bySeq = (a: OpRow, b: OpRow) => a.seq - b.seq;
    function some<T>(table: TableName, keys: Iterable<string>): T[] {
      const out: T[] = [];
      for (const k of keys) {
        const row = read<T>(table, k);
        if (row !== null) out.push(row);
      }
      return out;
    }
    function recordOps(c: string, id: string): OpRow[] {
      const ids = new Set(cleared ? [] : state.opsByRecord.get(key(c, id)));
      for (const [k, v] of overlay.ops) if (v !== DELETED && (v as OpRow).collection === c && (v as OpRow).recordId === id) ids.add(k);
      return some<OpRow>('ops', ids).sort(bySeq);
    }
    function listRecords(c: string, after: string | undefined, limit: number): RecordRow[] {
      const prefix = key(c, '');
      const idsIn = (keys: Iterable<string>) => Array.from(keys).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
      let ids = state.sortedIds.get(c);
      if (!ids) state.sortedIds.set(c, (ids = idsIn(state.records.rows.keys()).sort()));
      const added = idsIn(overlay.records.keys()).filter((id) => !state.records.rows.has(key(c, id)));
      if (added.length) ids = ids.concat(added).sort();
      // Binary search for the first id after `after`.
      let i = 0;
      for (let hi = after === undefined ? 0 : ids.length; i < hi; ) {
        const mid = (i + hi) >>> 1;
        if ((ids[mid] as string) > (after as string)) hi = mid;
        else i = mid + 1;
      }
      const out: RecordRow[] = [];
      for (; i < ids.length && out.length < limit; i++) {
        const row = read<RecordRow>('records', key(c, ids[i] as string));
        if (row) out.push(row); // null: deleted in this transaction
      }
      return out;
    }
    function countOps(): number {
      let n = cleared ? 0 : state.ops.rows.size;
      for (const [k, v] of overlay.ops) {
        const before = !cleared && state.ops.rows.has(k);
        if (v === DELETED && before) n--;
        else if (v !== DELETED && !before) n++;
      }
      return n;
    }

    const tx: StorageTx = {
      getRecord: async (c, id) => read<RecordRow>('records', key(c, id)),
      getRecords: async (c, ids) => some<RecordRow>('records', ids.map((id) => key(c, id))),
      listRecords: async (c, page = {}) => listRecords(c, page.after, page.limit ?? Infinity),
      putRecord: async (c, row) => write('records', key(c, row.id), row),
      deleteRecord: async (c, id) => write('records', key(c, id), DELETED),

      getShadow: async (c, id) => read<ShadowRow>('shadows', key(c, id)),
      getShadows: async (c, ids) => some<ShadowRow>('shadows', ids.map((id) => key(c, id))),
      listShadowIds: async (c) => all<ShadowRow>('shadows', key(c, '')).map((r) => r.id),
      putShadow: async (c, row) => write('shadows', key(c, row.id), row),
      deleteShadow: async (c, id) => write('shadows', key(c, id), DELETED),

      listOps: async (limit) => all<OpRow>('ops').sort(bySeq).slice(0, limit).map(clone),
      listRecordOps: async (c, id) => recordOps(c, id),
      putOp: async (op) => write('ops', op.opId, op),
      deleteOp: async (opId) => write('ops', opId, DELETED),
      countOps: async () => countOps(),

      listConflicts: async () => all<ConflictRow>('conflicts').sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)).map(clone),
      putConflict: async (row) => write('conflicts', row.id, row),
      deleteConflict: async (id) => write('conflicts', id, DELETED),

      getMeta: async (k) => read<string>('meta', k),
      setMeta: async (k, v) => write('meta', k, v),

      clear: async () => {
        cleared = true;
        for (const t of TABLES) overlay[t].clear();
      },
    };

    return fn(tx).then(
      (result) => {
        done = true;
        if (cleared) {
          for (const t of TABLES) (state[t] as Table<unknown>).rows.clear();
          state.opsByRecord.clear();
          state.sortedIds.clear();
        }
        for (const [k, v] of overlay.records) {
          if ((v === DELETED) === state.records.rows.has(k)) state.sortedIds.delete(k.slice(0, k.indexOf('\u0000')));
        }
        for (const [k, v] of overlay.ops) {
          const op = (v === DELETED ? state.ops.rows.get(k) : v) as OpRow | undefined;
          if (!op) continue;
          const rk = key(op.collection, op.recordId);
          const ids = state.opsByRecord.get(rk) ?? new Set<string>();
          if (v === DELETED) ids.delete(k);
          else ids.add(k);
          if (ids.size) state.opsByRecord.set(rk, ids);
          else state.opsByRecord.delete(rk);
        }
        for (const t of TABLES) {
          const rows = (state[t] as Table<unknown>).rows;
          for (const [k, v] of overlay[t]) {
            if (v === DELETED) rows.delete(k);
            else rows.set(k, v);
          }
        }
        return result;
      },
      (err) => {
        done = true;
        throw err;
      },
    );
  }

  return {
    async open() {
      opened = true;
    },
    transaction<T>(fn: (tx: StorageTx) => Promise<T>): Promise<T> {
      if (!opened) return Promise.reject(new Error('memoryStorage: call open() first'));
      const result = queue.then(() => run(fn));
      queue = result.catch(() => undefined);
      return result;
    },
    async close() {
      opened = false;
    },
  };
}
