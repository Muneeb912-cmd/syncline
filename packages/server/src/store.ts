// What the sync server needs from a database, and the in-memory version.
//
// The protocol logic lives in server.ts and talks only to this interface, so the same server runs
// on memory, SQLite (sqlite.ts) or any database someone writes a store for.

import type { Fields } from '@syncline/core';

/** A record as the server stores it. */
export interface StoredRecord {
  collection: string;
  id: string;
  /** Who can read the record (see SyncServerOptions.partitions). Set when it is created, then fixed. `''` without partitions. */
  partition: string;
  fields: Fields;
  deleted: boolean;
  version: number;
  /** HLC of the last write to each field, including removed fields. */
  fieldHlc: { [field: string]: string };
  deleteHlc: string | null;
  /** Client whose operation last changed the record. */
  lastClientId: string;
  /** Wall-clock milliseconds of the delete, for tombstone retention. */
  deletedAt: number | null;
}

export interface ClientRow {
  clientId: string;
  userId: string;
  /** Highest op seq processed for this client. */
  lastSeq: number;
  /** Wall-clock milliseconds of its last push. */
  lastPushAt: number;
}

export interface ServerMeta {
  /** Highest version given out. */
  head: number;
  /** Highest version of a removed tombstone. */
  prunedVersion: number;
  /** The server clock's last timestamp, so it never goes backwards across restarts or processes. */
  hlc: string | null;
}

export interface ChangesQuery {
  /** Only records with a greater version. */
  after: number;
  limit: number;
  /** Only records in these partitions. null: all. */
  partitions: string[] | null;
}

export interface ServerStoreTx {
  getMeta(): Promise<ServerMeta>;
  setMeta(meta: ServerMeta): Promise<void>;
  getClient(clientId: string): Promise<ClientRow | null>;
  putClient(row: ClientRow): Promise<void>;
  getRecord(collection: string, id: string): Promise<StoredRecord | null>;
  /** Insert, or replace the record with the same collection and id. */
  putRecord(record: StoredRecord): Promise<void>;
  /**
   * Records, tombstones included, in ascending version order. Must return `limit` rows if that
   * many match. This is the hot query: index (partition, version). Only called in read transactions.
   */
  listChanges(query: ChangesQuery): Promise<StoredRecord[]>;
  /** Remove tombstones with deletedAt ≤ `cutoff`. */
  deleteTombstones(cutoff: number): Promise<{ count: number; maxVersion: number }>;
  /** Forget clients with lastPushAt ≤ `cutoff`. Returns how many. */
  deleteClients(cutoff: number): Promise<number>;
}

export interface ServerStore {
  /**
   * Run `fn` in one transaction: all its writes are kept, or none if it throws.
   *
   * `write` transactions must not overlap, in this process or any other, from getMeta() to commit.
   * Versions come from `head`, so this is what keeps them in commit order (spec §6.3): use a lock,
   * for example `SELECT ... FOR UPDATE` on the meta row. `read` transactions must see one
   * consistent snapshot of committed data.
   */
  transaction<T>(mode: 'read' | 'write', fn: (tx: ServerStoreTx) => Promise<T>): Promise<T>;
}

/** Runs async jobs one at a time, in order. */
export function createQueue(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (job) => {
    const result = tail.then(job);
    tail = result.catch(() => undefined);
    return result;
  };
}

interface LogEntry {
  version: number;
  key: string;
}

/** Keeps everything in memory. For tests and development: data is gone when the process ends. */
export function memoryStore(): ServerStore {
  const enqueue = createQueue();
  const keyOf = (collection: string, id: string) => `${collection}\u0000${id}`;
  const records = new Map<string, StoredRecord>();
  const clients = new Map<string, ClientRow>();
  /** Per partition, every version in order. An entry is stale once its record has a newer version. */
  const logs = new Map<string, { entries: LogEntry[]; live: number }>();
  let meta: ServerMeta = { head: 0, prunedVersion: 0, hlc: null };

  const isCurrent = (e: LogEntry) => {
    const r = records.get(e.key);
    return r !== undefined && r.version === e.version;
  };

  function commitRecord(k: string, rec: StoredRecord) {
    const old = records.get(k);
    if (old) (logs.get(old.partition) as { live: number }).live--;
    records.set(k, rec);
    let log = logs.get(rec.partition);
    if (!log) logs.set(rec.partition, (log = { entries: [], live: 0 }));
    log.entries.push({ version: rec.version, key: k });
    log.live++;
    if (log.entries.length > 64 && log.entries.length > log.live * 2) log.entries = log.entries.filter(isCurrent);
  }

  function changesIn(entries: LogEntry[], after: number, limit: number): StoredRecord[] {
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((entries[mid] as LogEntry).version > after) hi = mid;
      else lo = mid + 1;
    }
    const out: StoredRecord[] = [];
    for (let i = lo; i < entries.length && out.length < limit; i++) {
      const e = entries[i] as LogEntry;
      if (isCurrent(e)) out.push(records.get(e.key) as StoredRecord);
    }
    return out;
  }

  return {
    transaction: (_mode, fn) =>
      enqueue(async () => {
        // Writes wait here and are kept only if fn succeeds.
        const newRecords = new Map<string, StoredRecord>();
        const newClients = new Map<string, ClientRow>();
        const after: (() => void)[] = [];
        let newMeta = meta;
        const result = await fn({
          getMeta: async () => ({ ...newMeta }),
          setMeta: async (m) => {
            newMeta = { ...m };
          },
          getClient: async (id) => newClients.get(id) ?? clients.get(id) ?? null,
          putClient: async (row) => {
            newClients.set(row.clientId, { ...row });
          },
          getRecord: async (c, id) => newRecords.get(keyOf(c, id)) ?? records.get(keyOf(c, id)) ?? null,
          putRecord: async (rec) => {
            newRecords.set(keyOf(rec.collection, rec.id), rec);
          },
          listChanges: async (q) => {
            const names = q.partitions ?? Array.from(logs.keys());
            const found: StoredRecord[] = [];
            for (const name of names) {
              const log = logs.get(name);
              if (log) for (const r of changesIn(log.entries, q.after, q.limit)) found.push(r);
            }
            return found.sort((a, b) => a.version - b.version).slice(0, q.limit);
          },
          deleteTombstones: async (cutoff) => {
            const gone: [string, StoredRecord][] = [];
            let maxVersion = 0;
            for (const [k, r] of records) {
              if (!r.deleted || r.deletedAt === null || r.deletedAt > cutoff) continue;
              gone.push([k, r]);
              maxVersion = Math.max(maxVersion, r.version);
            }
            after.push(() => {
              for (const [k, r] of gone) {
                records.delete(k);
                (logs.get(r.partition) as { live: number }).live--;
              }
            });
            return { count: gone.length, maxVersion };
          },
          deleteClients: async (cutoff) => {
            const gone = Array.from(clients.values()).filter((c) => c.lastPushAt <= cutoff);
            after.push(() => gone.forEach((c) => clients.delete(c.clientId)));
            return gone.length;
          },
        });
        // In version order: a record written twice keeps its first place in the map.
        for (const [k, r] of Array.from(newRecords).sort((a, b) => a[1].version - b[1].version)) commitRecord(k, r);
        for (const [k, c] of newClients) clients.set(k, c);
        for (const f of after) f();
        meta = newMeta;
        return result;
      }),
  };
}
