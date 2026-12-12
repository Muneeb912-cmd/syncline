// Server store on SQLite. It takes an open database instead of importing a driver, so it works
// with Node's built-in `node:sqlite` and with any driver that has the same three methods, such as
// better-sqlite3, and the package keeps working on Node versions without `node:sqlite`.

import type { Fields } from '@syncline/core';
import { createQueue, type ClientRow, type ServerStore, type ServerStoreTx, type StoredRecord } from './store.js';

export interface SqliteStatement {
  run(...params: (string | number | null)[]): unknown;
  get(...params: (string | number | null)[]): unknown;
  all(...params: (string | number | null)[]): unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
}

export interface SqliteStoreOptions {
  /** Put before every table and index name. Letters, digits and `_`. Default `syncline_`. */
  tablePrefix?: string;
  /** Use WAL mode, so reads and writes do not block each other. Default true. */
  wal?: boolean;
  /** How long a transaction waits for another connection's write to finish. Default 5000 ms. */
  busyTimeoutMs?: number;
}

interface Row {
  collection: string;
  id: string;
  partition: string;
  version: number;
  fields: string;
  field_hlc: string;
  delete_hlc: string | null;
  deleted_at: number | null;
  last_client_id: string;
}

const LAYOUT = 1;

const toRecord = (r: Row): StoredRecord => ({
  collection: r.collection,
  id: r.id,
  partition: r.partition,
  fields: JSON.parse(r.fields) as Fields,
  deleted: r.deleted_at !== null,
  version: r.version,
  fieldHlc: JSON.parse(r.field_hlc) as { [field: string]: string },
  deleteHlc: r.delete_hlc,
  lastClientId: r.last_client_id,
  deletedAt: r.deleted_at,
});

/**
 * Give the store its own connection: it opens transactions on it. Several processes may share one
 * database file, each with its own connection.
 */
export function sqliteStore(db: SqliteDatabase, options: SqliteStoreOptions = {}): ServerStore {
  const p = options.tablePrefix ?? 'syncline_';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) throw new Error('syncline server: tablePrefix may hold only letters, digits and _');
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))};`);
  if (options.wal !== false) db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS ${p}meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT OR IGNORE INTO ${p}meta (key, value) VALUES ('layout', '${LAYOUT}');
    CREATE TABLE IF NOT EXISTS ${p}clients (client_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, last_seq INTEGER NOT NULL, last_push_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ${p}records (
      collection TEXT NOT NULL, id TEXT NOT NULL, partition TEXT NOT NULL, version INTEGER NOT NULL,
      fields TEXT NOT NULL, field_hlc TEXT NOT NULL, delete_hlc TEXT, deleted_at INTEGER, last_client_id TEXT NOT NULL,
      PRIMARY KEY (collection, id));
    CREATE UNIQUE INDEX IF NOT EXISTS ${p}records_version ON ${p}records (version);
    CREATE INDEX IF NOT EXISTS ${p}records_partition ON ${p}records (partition, version);
    CREATE INDEX IF NOT EXISTS ${p}records_deleted ON ${p}records (deleted_at) WHERE deleted_at IS NOT NULL;
    COMMIT;`);

  const getMeta = db.prepare(`SELECT value FROM ${p}meta WHERE key = ?`);
  const setMeta = db.prepare(`INSERT OR REPLACE INTO ${p}meta (key, value) VALUES (?, ?)`);
  const getClient = db.prepare(`SELECT * FROM ${p}clients WHERE client_id = ?`);
  const putClient = db.prepare(`INSERT OR REPLACE INTO ${p}clients (client_id, user_id, last_seq, last_push_at) VALUES (?, ?, ?, ?)`);
  const getRecord = db.prepare(`SELECT * FROM ${p}records WHERE collection = ? AND id = ?`);
  const putRecord = db.prepare(
    `INSERT OR REPLACE INTO ${p}records (collection, id, partition, version, fields, field_hlc, delete_hlc, deleted_at, last_client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const listAll = db.prepare(`SELECT * FROM ${p}records WHERE version > ? ORDER BY version LIMIT ?`);
  const listPartition = db.prepare(`SELECT * FROM ${p}records WHERE partition = ? AND version > ? ORDER BY version LIMIT ?`);
  const findTombstones = db.prepare(`SELECT COUNT(*) AS count, MAX(version) AS max FROM ${p}records WHERE deleted_at <= ?`);
  const deleteTombstones = db.prepare(`DELETE FROM ${p}records WHERE deleted_at <= ?`);
  const countClients = db.prepare(`SELECT COUNT(*) AS count FROM ${p}clients WHERE last_push_at <= ?`);
  const deleteClients = db.prepare(`DELETE FROM ${p}clients WHERE last_push_at <= ?`);

  const readMeta = (key: string) => {
    const row = getMeta.get(key) as { value: string } | undefined;
    return row ? row.value : null;
  };
  const layout = Number(readMeta('layout'));
  if (layout !== LAYOUT) throw new Error(`syncline server: the database has table layout ${layout}, this version needs ${LAYOUT}`);

  // From here on, wait for locks in begin() and not inside SQLite: its own wait would block the
  // whole process, including the request that holds the lock.
  db.exec('PRAGMA busy_timeout = 0;');
  async function begin(sql: string) {
    const { setTimeout } = globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown };
    const giveUpAt = Date.now() + busyTimeoutMs;
    for (let wait = 1; ; wait = Math.min(wait * 2, 50)) {
      try {
        db.exec(sql);
        return;
      } catch (err) {
        if (!/locked|busy/i.test(String(err)) || Date.now() >= giveUpAt) throw err;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
    }
  }

  const tx: ServerStoreTx = {
    getMeta: async () => ({ head: Number(readMeta('head') ?? 0), prunedVersion: Number(readMeta('prunedVersion') ?? 0), hlc: readMeta('hlc') }),
    setMeta: async (m) => {
      setMeta.run('head', String(m.head));
      setMeta.run('prunedVersion', String(m.prunedVersion));
      if (m.hlc !== null) setMeta.run('hlc', m.hlc);
    },
    getClient: async (id) => {
      const r = getClient.get(id) as { client_id: string; user_id: string; last_seq: number; last_push_at: number } | undefined;
      return r ? { clientId: r.client_id, userId: r.user_id, lastSeq: r.last_seq, lastPushAt: r.last_push_at } : null;
    },
    putClient: async (c: ClientRow) => {
      putClient.run(c.clientId, c.userId, c.lastSeq, c.lastPushAt);
    },
    getRecord: async (collection, id) => {
      const r = getRecord.get(collection, id) as Row | undefined;
      return r ? toRecord(r) : null;
    },
    putRecord: async (r) => {
      putRecord.run(r.collection, r.id, r.partition, r.version, JSON.stringify(r.fields), JSON.stringify(r.fieldHlc), r.deleteHlc, r.deletedAt, r.lastClientId);
    },
    listChanges: async (q) => {
      if (q.partitions === null) return (listAll.all(q.after, q.limit) as Row[]).map(toRecord);
      // One short index scan per partition, then merge. A single query over several partitions
      // would have to sort every remaining row for each page of a first sync.
      const rows: Row[] = [];
      for (const name of q.partitions) for (const r of listPartition.all(name, q.after, q.limit) as Row[]) rows.push(r);
      return rows.sort((a, b) => a.version - b.version).slice(0, q.limit).map(toRecord);
    },
    deleteTombstones: async (cutoff) => {
      const r = findTombstones.get(cutoff) as { count: number; max: number | null };
      if (r.count > 0) deleteTombstones.run(cutoff);
      return { count: r.count, maxVersion: r.max ?? 0 };
    },
    deleteClients: async (cutoff) => {
      const { count } = countClients.get(cutoff) as { count: number };
      if (count > 0) deleteClients.run(cutoff);
      return count;
    },
  };

  // One connection has one transaction at a time, so reads queue too. Otherwise a read could see
  // the uncommitted writes of a push that is waiting for an async hook.
  const enqueue = createQueue();
  return {
    transaction: (mode, fn) =>
      enqueue(async () => {
        await begin(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
        try {
          const result = await fn(tx);
          db.exec('COMMIT');
          return result;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }),
  };
}
