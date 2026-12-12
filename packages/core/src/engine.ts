// The sync engine. Writes go to storage and the outbox in one transaction; a sync cycle pushes
// the outbox, then pulls changes. The app reads the view: confirmed server state with pending ops
// replayed on top (rebase). See ENGINEERING.md §5.3 and spec/PROTOCOL.md.

import { backoffDelay, type BackoffOptions } from './backoff.js';
import { createEmitter } from './emitter.js';
import { isSyncError, syncError, type SyncError, type SyncErrorCode } from './errors.js';
import { createHlcClock, decodeHlc, type HlcClock } from './hlc.js';
import { applyOp, compact } from './ops.js';
import { defaultTimers, silentLogger, type Logger, type TimerHandle, type Timers } from './platform.js';
import { resolveRandom, type RandomBytes } from './random.js';
import type { ConflictRow, OpRow, StorageAdapter, StorageTx } from './storage.js';
import type { Transport } from './transport.js';
import {
  MAX_PULL_LIMIT,
  MAX_PUSH_OPS,
  PROTOCOL_VERSION,
  type Change,
  type Fields,
  type Op,
  type OpKind,
  type PullResponse,
  type PushResponse,
  type PushResult,
  type SyncRecord,
} from './types.js';
import { uuidv7 } from './uuid.js';
import { checkFields, isCollectionName, isId, jsonEqual } from './validate.js';
import { compareVersion, isVersion } from './version.js';

export interface CollectionConfig {
  /** Whether bindings such as @syncline/redux keep this collection in memory. Default true. */
  mirror?: boolean;
}

export interface SyncEngineOptions {
  storage: StorageAdapter;
  transport: Transport;
  /** Every collection the app syncs. Changes for other collections are ignored. */
  collections: { [name: string]: CollectionConfig };
  /** The app's data schema version, sent with every request. A positive integer. */
  schemaVersion: number;
  /** Milliseconds since the epoch. Default Date.now. */
  wallClock?: () => number;
  /** Random bytes for IDs. See ENGINEERING.md §10.2 for the default. */
  random?: RandomBytes;
  /** Default: the platform's setTimeout and clearTimeout. */
  timers?: Timers;
  /** Default: silent. */
  logger?: Logger;
  /** Ops per push request, 1-500. Default 500. */
  pushBatchSize?: number;
  /** Changes per pull page, 1-1000. Default 1000. */
  pullLimit?: number;
  /** Wait this long after a local change before syncing, to batch changes. Default 1000 ms. */
  debounceMs?: number;
  /** Pull this often while started. 0 turns polling off. Default 60 s. */
  pollIntervalMs?: number;
  backoff?: BackoffOptions;
}

export type PauseReason = 'auth' | 'upgrade' | 'error';

export interface SyncStatus {
  /** start() was called and stop() was not. */
  started: boolean;
  /** False when the app said so (setOnline(false)) or the last request could not reach the server. */
  online: boolean;
  syncing: boolean;
  /** Ops waiting in the outbox. */
  pending: number;
  /** Wall-clock milliseconds of the last successful cycle. */
  lastSyncedAt: number | null;
  /** Why syncing stopped until resume() is called, if it did. */
  paused: PauseReason | null;
  /** Code of the last failure, cleared by a successful cycle. */
  error: SyncErrorCode | null;
}

export interface ChangeEvent {
  collection: string;
  /** Records created or changed, as they are now. */
  upserted: SyncRecord[];
  /** Ids of records that no longer exist. */
  removed: string[];
  /** `local`: a write on this device. `remote`: a pull or a push answer. */
  source: 'local' | 'remote';
}

export interface RejectedEvent {
  op: Op;
  code: string;
  message: string;
}

export interface SyncEvents {
  /** Once per collection per committed transaction. */
  changed: ChangeEvent;
  status: SyncStatus;
  /** The server refused an op. Its local effect has been rolled back. */
  rejected: RejectedEvent;
  /** `manual` policy: the server did not apply an op because the record changed meanwhile. */
  conflict: ConflictRow;
  /** Something failed that the app may want to log. Syncing continues or retries. */
  error: Error;
}

export interface SyncResult {
  ok: boolean;
  pushed: number;
  pulled: number;
  error?: SyncError | Error;
}

export interface SyncEngine {
  /** Open storage and load state. Call once before anything else. */
  open(): Promise<void>;
  /** Start background syncing: now, after local changes, on a poll interval and with backoff after failures. */
  start(): void;
  stop(): void;
  /** Run one sync cycle now. If one is running, a second one runs after it. Never rejects. */
  sync(): Promise<SyncResult>;
  /** Tell the engine whether the device is online. While false, background syncing waits. */
  setOnline(online: boolean): void;
  /** Clear a pause (for example after new credentials) and sync. */
  resume(): void;

  /** Create or replace a record. Generates a UUIDv7 id if `record.id` is missing. Resolves once durable. */
  put(collection: string, record: Partial<SyncRecord> & Fields): Promise<SyncRecord>;
  /** Set some fields of an existing record. Rejects with NOT_FOUND if it does not exist locally. */
  patch(collection: string, id: string, fields: Fields): Promise<SyncRecord>;
  /** Delete a record. Resolves true once durable, or false if the record did not exist locally (nothing to do). */
  remove(collection: string, id: string): Promise<boolean>;

  get(collection: string, id: string): Promise<SyncRecord | null>;
  getAll(collection: string): Promise<SyncRecord[]>;
  pendingCount(): Promise<number>;
  conflicts(): Promise<ConflictRow[]>;
  dismissConflict(id: string): Promise<void>;

  status(): SyncStatus;
  on<K extends keyof SyncEvents>(event: K, listener: (payload: SyncEvents[K]) => void): () => void;

  readonly clientId: string;
  readonly collections: { readonly [name: string]: CollectionConfig };

  /** Delete all local data, including unsynced changes, and start over as a new client. Use on logout. */
  wipe(): Promise<void>;
  /** Stop syncing, wait for a running cycle and close storage. */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------

const toRecord = (id: string, fields: Fields): SyncRecord => ({ ...fields, id });
const stripSent = ({ sent: _sent, ...op }: OpRow): Op => op;

/** Collects what a transaction changed, so events go out only after it commits. */
class Changes {
  private byCollection = new Map<string, { upserted: Map<string, SyncRecord>; removed: Set<string> }>();
  readonly rejected: RejectedEvent[] = [];
  readonly conflicts: ConflictRow[] = [];

  private entry(collection: string) {
    let e = this.byCollection.get(collection);
    if (!e) this.byCollection.set(collection, (e = { upserted: new Map(), removed: new Set() }));
    return e;
  }
  upsert(collection: string, record: SyncRecord) {
    const e = this.entry(collection);
    e.removed.delete(record.id);
    e.upserted.set(record.id, record);
  }
  remove(collection: string, id: string) {
    const e = this.entry(collection);
    e.upserted.delete(id);
    e.removed.add(id);
  }
  events(source: ChangeEvent['source']): ChangeEvent[] {
    const out: ChangeEvent[] = [];
    for (const [collection, e] of this.byCollection) {
      if (e.upserted.size || e.removed.size) out.push({ collection, upserted: Array.from(e.upserted.values()), removed: Array.from(e.removed), source });
    }
    return out;
  }
}

const STATUSES = ['applied', 'merged', 'duplicate', 'conflict', 'rejected'];

function isPlainObject(v: unknown): v is { [k: string]: unknown } {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function badResponse(what: string): SyncError {
  return syncError('BAD_RESPONSE', `syncline: server response does not follow the protocol: ${what}`);
}

function checkState(r: { [k: string]: unknown }, what: string) {
  if (!(r.version === null || isVersion(r.version))) throw badResponse(`${what}.version`);
  if (typeof r.deleted !== 'boolean') throw badResponse(`${what}.deleted`);
  if (!r.deleted && !isPlainObject(r.fields)) throw badResponse(`${what}.fields`);
}

function checkPushResponse(res: unknown): PushResponse {
  if (!isPlainObject(res) || !Array.isArray(res.results) || typeof res.serverHlc !== 'string') throw badResponse('push body');
  res.results.forEach((r, i) => {
    if (!isPlainObject(r) || typeof r.opId !== 'string' || typeof r.status !== 'string' || STATUSES.indexOf(r.status) < 0) throw badResponse(`results[${i}]`);
    if (r.status !== 'rejected') checkState(r, `results[${i}]`);
  });
  return res as unknown as PushResponse;
}

function checkPullResponse(res: unknown): PullResponse {
  if (!isPlainObject(res) || !Array.isArray(res.changes) || typeof res.hasMore !== 'boolean' || typeof res.serverHlc !== 'string') throw badResponse('pull body');
  if (!(res.cursor === null || typeof res.cursor === 'string')) throw badResponse('cursor');
  res.changes.forEach((c, i) => {
    if (!isPlainObject(c) || typeof c.collection !== 'string' || !isId(c.id) || !isVersion(c.version)) throw badResponse(`changes[${i}]`);
    checkState(c, `changes[${i}]`);
  });
  return res as unknown as PullResponse;
}

export function createSyncEngine(options: SyncEngineOptions): SyncEngine {
  const { storage, transport } = options;
  const logger = options.logger ?? silentLogger;
  const wallClock = options.wallClock ?? (() => Date.now());
  const random = resolveRandom(options.random, logger);
  const random01 = () => {
    const b = random(4);
    return ((b[0] as number) * 0x1000000 + (b[1] as number) * 0x10000 + (b[2] as number) * 0x100 + (b[3] as number)) / 0x100000000;
  };
  let timers: Timers | null = options.timers ?? null;
  const getTimers = () => (timers = timers ?? defaultTimers());
  let pushBatchSize = Math.max(1, Math.min(MAX_PUSH_OPS, Math.floor(options.pushBatchSize ?? MAX_PUSH_OPS)));
  const pullLimit = Math.max(1, Math.min(MAX_PULL_LIMIT, Math.floor(options.pullLimit ?? MAX_PULL_LIMIT)));
  const debounceMs = options.debounceMs ?? 1000;
  const pollIntervalMs = options.pollIntervalMs ?? 60_000;
  const backoff = options.backoff ?? {};

  if (!Number.isInteger(options.schemaVersion) || options.schemaVersion < 1) throw new Error('syncline: schemaVersion must be a positive integer');
  const collections: { [name: string]: CollectionConfig } = {};
  for (const name of Object.keys(options.collections)) {
    if (!isCollectionName(name)) throw new Error(`syncline: invalid collection name "${name}"`);
    collections[name] = { mirror: true, ...options.collections[name] };
  }

  const emitter = createEmitter<SyncEvents>((err) => logger.error?.('syncline: event listener threw', err));

  // State loaded by open().
  let opened = false;
  let closed = false;
  let clientId = '';
  let clock: HlcClock = createHlcClock({ node: 'unopened', wallClock });
  let seq = 0;
  let cursor: string | null = null;

  // Scheduling state.
  let status: SyncStatus = { started: false, online: true, syncing: false, pending: 0, lastSyncedAt: null, paused: null, error: null };
  let appOnline = true;
  let attempt = 0;
  let timer: TimerHandle | null = null;
  let timerAt = 0;
  let current: Promise<SyncResult> | null = null;
  let queued: Promise<SyncResult> | null = null;

  function setStatus(patch: Partial<SyncStatus>) {
    const next = { ...status, ...patch };
    if (jsonEqual(next, status)) return;
    status = next;
    emitter.emit('status', { ...status });
  }

  function ensureOpen() {
    if (closed) throw syncError('CLOSED', 'syncline: engine is closed');
    if (!opened) throw syncError('CLOSED', 'syncline: call open() first');
  }

  /** Run a transaction, then emit what it changed. */
  async function withTx<T>(source: ChangeEvent['source'], fn: (tx: StorageTx, changes: Changes) => Promise<T>): Promise<T> {
    const changes = new Changes();
    let pending = 0;
    const result = await storage.transaction(async (tx) => {
      const r = await fn(tx, changes);
      pending = await tx.countOps();
      return r;
    });
    for (const e of changes.events(source)) emitter.emit('changed', e);
    for (const r of changes.rejected) emitter.emit('rejected', r);
    for (const c of changes.conflicts) emitter.emit('conflict', c);
    setStatus({ pending });
    return result;
  }

  async function setView(tx: StorageTx, changes: Changes, collection: string, id: string, fields: Fields | null, version: string | null) {
    const old = await tx.getRecord(collection, id);
    if (fields === null) {
      if (old) {
        await tx.deleteRecord(collection, id);
        changes.remove(collection, id);
      }
      return;
    }
    await tx.putRecord(collection, { id, fields, version });
    if (!old || !jsonEqual(old.fields, fields)) changes.upsert(collection, toRecord(id, fields));
  }

  /** Recompute a record's view from its shadow and pending ops. Drops the shadow when no ops remain. */
  async function rebase(tx: StorageTx, changes: Changes, collection: string, id: string): Promise<Fields | null> {
    const shadow = await tx.getShadow(collection, id);
    if (!shadow) {
      const view = await tx.getRecord(collection, id);
      return view ? view.fields : null;
    }
    const ops = await tx.listRecordOps(collection, id);
    let fields = shadow.fields;
    for (const op of ops) fields = applyOp(fields, op);
    if (ops.length === 0) await tx.deleteShadow(collection, id);
    await setView(tx, changes, collection, id, fields, shadow.version);
    return fields;
  }

  // --- Writes ----------------------------------------------------------------------------------

  async function mutate(kind: OpKind, collection: string, id: string, fields?: Fields): Promise<{ fields: Fields | null; wrote: boolean }> {
    ensureOpen();
    if (!collections[collection]) throw syncError('INVALID', `syncline: unknown collection "${collection}"`);
    if (!isId(id)) throw syncError('INVALID', 'syncline: record id must be a string of 1-128 characters');
    if (fields !== undefined) {
      const problem = checkFields(fields);
      if (problem) throw syncError('INVALID', `syncline: ${problem}`);
    }
    const result = await withTx('local', async (tx, changes) => {
      const view = await tx.getRecord(collection, id);
      if (!view && kind === 'patch') throw syncError('NOT_FOUND', `syncline: no record "${id}" in "${collection}"`);
      if (!view && kind === 'delete') return { fields: null, wrote: false };

      let shadow = await tx.getShadow(collection, id);
      if (!shadow) {
        shadow = view ? { id, fields: view.fields, version: view.version } : { id, fields: null, version: null };
        await tx.putShadow(collection, shadow);
      }
      const op: Op = {
        opId: uuidv7(wallClock(), random),
        clientId,
        seq: ++seq,
        collection,
        recordId: id,
        kind,
        ...(fields !== undefined ? { fields } : {}),
        baseVersion: shadow.version,
        hlc: clock.now(),
      };
      const ops = await tx.listRecordOps(collection, id);
      const last = ops[ops.length - 1];
      const merged = last && !last.sent ? compact(last, op, ops.length === 1) : ({ action: 'append' } as const);
      if (merged.action === 'replace') await tx.putOp({ ...merged.op, sent: false });
      else if (merged.action === 'drop') await tx.deleteOp((last as OpRow).opId);
      else await tx.putOp({ ...op, sent: false });

      await tx.setMeta('seq', String(seq));
      await tx.setMeta('hlc', clock.last() as string);
      return { fields: await rebase(tx, changes, collection, id), wrote: true };
    });
    if (result.wrote) scheduleSync(debounceMs);
    return result;
  }

  // --- Push ------------------------------------------------------------------------------------

  async function applyResult(tx: StorageTx, changes: Changes, op: OpRow, r: PushResult) {
    await tx.deleteOp(op.opId);
    if (r.status === 'rejected') {
      changes.rejected.push({ op: stripSent(op), code: String(r.code ?? 'REJECTED'), message: String(r.message ?? '') });
    } else {
      const state = { version: r.version ?? null, deleted: r.deleted === true, ...(r.deleted ? {} : { fields: r.fields as Fields }) };
      const shadow = await tx.getShadow(op.collection, op.recordId);
      if (!shadow || compareVersion(state.version, shadow.version) >= 0) {
        await tx.putShadow(op.collection, { id: op.recordId, fields: state.deleted ? null : (state.fields as Fields), version: state.version });
      }
      if (r.status === 'conflict') {
        const row: ConflictRow = { id: op.opId, collection: op.collection, recordId: op.recordId, op: stripSent(op), server: state, at: wallClock() };
        await tx.putConflict(row);
        changes.conflicts.push(row);
      }
    }
    await rebase(tx, changes, op.collection, op.recordId);
  }

  /** Push until the outbox is empty. Returns how many ops the server answered. */
  async function pushAll(): Promise<number> {
    let answered = 0;
    for (let round = 0; round < 100; round++) {
      const batch = await storage.transaction(async (tx) => {
        const ops = await tx.listOps(pushBatchSize);
        for (const o of ops) if (!o.sent) await tx.putOp({ ...o, sent: true });
        return ops;
      });
      if (batch.length === 0) return answered;

      const response = checkPushResponse(await transport.push({ protocol: PROTOCOL_VERSION, schemaVersion: options.schemaVersion, clientId, ops: batch.map(stripSent) }));
      if (decodeHlc(response.serverHlc)) clock.receive(response.serverHlc);

      const byId = new Map(batch.map((o) => [o.opId, o] as [string, OpRow]));
      const count = await withTx('remote', async (tx, changes) => {
        let n = 0;
        for (const r of response.results) {
          const op = byId.get(r.opId);
          if (!op) continue;
          byId.delete(r.opId); // a repeated result for the same op is ignored
          await applyResult(tx, changes, op, r);
          n++;
        }
        const last = clock.last();
        if (last) await tx.setMeta('hlc', last);
        return n;
      });
      answered += count;
      // The server may stop early (spec §5.2). If it answered nothing, retry later instead of looping.
      if (count === 0) throw syncError('RETRY', 'syncline: server answered none of the pushed ops');
    }
    return answered;
  }

  // --- Pull ------------------------------------------------------------------------------------

  async function applyChange(tx: StorageTx, changes: Changes, ch: Change) {
    const fields = ch.deleted ? null : (ch.fields as Fields);
    const shadow = await tx.getShadow(ch.collection, ch.id);
    if (shadow) {
      if (compareVersion(ch.version, shadow.version) >= 0) {
        await tx.putShadow(ch.collection, { id: ch.id, fields, version: ch.version });
        await rebase(tx, changes, ch.collection, ch.id);
      }
      return;
    }
    const view = await tx.getRecord(ch.collection, ch.id);
    if (!view || compareVersion(ch.version, view.version) >= 0) await setView(tx, changes, ch.collection, ch.id, fields, ch.version);
  }

  /** End of a snapshot: anything local the snapshot did not mention no longer exists (spec §7.3). */
  async function finishSnapshot(tx: StorageTx, changes: Changes, seen: Map<string, Set<string>>) {
    for (const collection of Object.keys(collections)) {
      const ids = seen.get(collection) ?? new Set<string>();
      const pending = new Set(await tx.listShadowIds(collection));
      for (const id of pending) {
        if (ids.has(id)) continue;
        await tx.putShadow(collection, { id, fields: null, version: null });
        await rebase(tx, changes, collection, id);
      }
      for (const row of await tx.listRecords(collection)) {
        if (!ids.has(row.id) && !pending.has(row.id)) await setView(tx, changes, collection, row.id, null, null);
      }
    }
  }

  async function pullAll(): Promise<number> {
    let pulled = 0;
    let snapshot = cursor === null;
    let seen = new Map<string, Set<string>>();
    let pageCursor = cursor;
    let resets = 0;
    for (let page = 0; page < 1000; page++) {
      let response: PullResponse;
      try {
        response = checkPullResponse(await transport.pull({ protocol: PROTOCOL_VERSION, schemaVersion: options.schemaVersion, clientId, cursor: pageCursor, limit: pullLimit }));
      } catch (err) {
        if (isSyncError(err) && err.code === 'RESET_REQUIRED' && !(snapshot && pageCursor === null) && resets++ < 3) {
          // Our cursor is older than the server's tombstones. Start a snapshot; the outbox stays.
          logger.info?.('syncline: server asked for a reset; starting a snapshot');
          await storage.transaction((tx) => tx.setMeta('cursor', 'null'));
          cursor = null;
          pageCursor = null;
          snapshot = true;
          seen = new Map();
          continue;
        }
        throw err;
      }
      if (decodeHlc(response.serverHlc)) clock.receive(response.serverHlc);
      const finished = !response.hasMore;
      await withTx('remote', async (tx, changes) => {
        for (const ch of response.changes) {
          if (!collections[ch.collection]) continue; // spec §7.2: ignore unknown collections
          if (snapshot) {
            let s = seen.get(ch.collection);
            if (!s) seen.set(ch.collection, (s = new Set()));
            s.add(ch.id);
          }
          await applyChange(tx, changes, ch);
        }
        if (snapshot && finished) await finishSnapshot(tx, changes, seen);
        // A snapshot's cursor is saved only when it ends, so a crash restarts it from null.
        if ((!snapshot || finished) && response.cursor !== null) await tx.setMeta('cursor', JSON.stringify(response.cursor));
        const last = clock.last();
        if (last) await tx.setMeta('hlc', last);
      });
      pulled += response.changes.length;
      pageCursor = response.cursor;
      if (!snapshot || finished) cursor = pageCursor;
      if (finished) return pulled;
    }
    return pulled;
  }

  // --- Cycle and scheduling ------------------------------------------------------------------

  async function cycle(): Promise<SyncResult> {
    if (closed || !opened) return { ok: false, pushed: 0, pulled: 0, error: syncError('CLOSED', 'syncline: engine is not open') };
    if (status.paused) return { ok: false, pushed: 0, pulled: 0, error: syncError(status.error ?? 'AUTH', `syncline: syncing is paused (${status.paused})`) };
    setStatus({ syncing: true });
    let pushed = 0;
    let pulled = 0;
    try {
      pushed = await pushAll();
      pulled = await pullAll();
      attempt = 0;
      setStatus({ syncing: false, online: appOnline, error: null, lastSyncedAt: wallClock() });
      scheduleAfterSuccess();
      return { ok: true, pushed, pulled };
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      const code: SyncErrorCode = isSyncError(e) ? e.code : 'RETRY';
      if (!isSyncError(e)) {
        logger.error?.('syncline: sync cycle failed', e);
        emitter.emit('error', e);
      }
      if (code === 'AUTH') setStatus({ syncing: false, paused: 'auth', error: code });
      else if (code === 'UPGRADE_REQUIRED') setStatus({ syncing: false, paused: 'upgrade', error: code });
      else if (code === 'BAD_RESPONSE' || code === 'CLOSED') {
        emitter.emit('error', e);
        setStatus({ syncing: false, paused: 'error', error: code });
      } else {
        if (code === 'TOO_LARGE') pushBatchSize = Math.max(1, Math.floor(pushBatchSize / 2));
        setStatus({ syncing: false, error: code, ...(code === 'NETWORK' ? { online: false } : {}) });
        const wait = backoffDelay(attempt++, backoff, random01);
        scheduleSync(Math.max(wait, isSyncError(e) && e.retryAfterMs !== undefined ? e.retryAfterMs : 0), true);
      }
      return { ok: false, pushed, pulled, error: e };
    }
  }

  function sync(): Promise<SyncResult> {
    if (!current) {
      current = cycle().then((r) => {
        current = null;
        return r;
      });
      return current;
    }
    if (!queued) {
      queued = current.then(() => {
        queued = null;
        return sync();
      });
    }
    return queued;
  }

  /** Arrange a background sync in `ms`. An earlier pending timer wins unless `replace` is set. */
  function scheduleSync(ms: number, replace = false) {
    if (!status.started || closed) return;
    const at = wallClock() + ms;
    const t = getTimers();
    if (timer !== null) {
      if (!replace && timerAt <= at) return;
      t.clearTimeout(timer);
    }
    timerAt = at;
    timer = t.setTimeout(() => {
      timer = null;
      if (status.started && appOnline && !status.paused && !closed) void sync();
    }, Math.max(0, ms));
  }

  /** After a successful cycle: sync again at once if changes arrived meanwhile, else poll. */
  function scheduleAfterSuccess() {
    if (status.pending > 0) scheduleSync(0, true);
    else if (pollIntervalMs > 0) scheduleSync(pollIntervalMs, true);
    else clearTimer();
  }

  function clearTimer() {
    if (timer !== null) getTimers().clearTimeout(timer);
    timer = null;
  }

  // --- Public API ------------------------------------------------------------------------------

  const engine: SyncEngine = {
    async open() {
      if (opened) return;
      if (closed) throw syncError('CLOSED', 'syncline: engine is closed');
      await storage.open();
      let pending = 0;
      let last: string | null = null;
      await storage.transaction(async (tx) => {
        let id = await tx.getMeta('clientId');
        if (!id) {
          id = uuidv7(wallClock(), random);
          await tx.setMeta('clientId', id);
        }
        clientId = id;
        seq = Number((await tx.getMeta('seq')) ?? '0') || 0;
        last = await tx.getMeta('hlc');
        cursor = JSON.parse((await tx.getMeta('cursor')) ?? 'null') as string | null;
        await tx.setMeta('schemaVersion', String(options.schemaVersion));
        pending = await tx.countOps();
      });
      clock = createHlcClock({ node: clientId, wallClock, last });
      opened = true;
      setStatus({ pending });
    },

    start() {
      ensureOpen();
      if (status.started) return;
      setStatus({ started: true });
      scheduleSync(0, true);
    },

    stop() {
      clearTimer();
      setStatus({ started: false });
    },

    sync,

    setOnline(online) {
      appOnline = online;
      setStatus({ online });
      if (online) {
        attempt = 0;
        scheduleSync(0, true);
      }
    },

    resume() {
      if (status.paused) setStatus({ paused: null, error: null });
      attempt = 0;
      scheduleSync(0, true);
    },

    async put(collection, record) {
      const { id: given, ...fields } = record;
      const id = given === undefined ? uuidv7(wallClock(), random) : given;
      if (typeof id !== 'string') throw syncError('INVALID', 'syncline: record id must be a string');
      const result = await mutate('put', collection, id, fields as Fields);
      return toRecord(id, result.fields as Fields);
    },

    async patch(collection, id, fields) {
      const result = await mutate('patch', collection, id, fields);
      return toRecord(id, result.fields as Fields);
    },

    async remove(collection, id) {
      return (await mutate('delete', collection, id)).wrote;
    },

    async get(collection, id) {
      ensureOpen();
      const row = await storage.transaction((tx) => tx.getRecord(collection, id));
      return row ? toRecord(row.id, row.fields) : null;
    },

    async getAll(collection) {
      ensureOpen();
      const rows = await storage.transaction((tx) => tx.listRecords(collection));
      return rows.map((r) => toRecord(r.id, r.fields));
    },

    async pendingCount() {
      ensureOpen();
      return storage.transaction((tx) => tx.countOps());
    },

    async conflicts() {
      ensureOpen();
      return storage.transaction((tx) => tx.listConflicts());
    },

    async dismissConflict(id) {
      ensureOpen();
      await storage.transaction((tx) => tx.deleteConflict(id));
    },

    status: () => ({ ...status }),

    on: (event, listener) => emitter.on(event, listener),

    get clientId() {
      return clientId;
    },

    collections,

    async wipe() {
      ensureOpen();
      if (current) await current;
      await withTx('local', async (tx, changes) => {
        for (const collection of Object.keys(collections)) {
          for (const row of await tx.listRecords(collection)) changes.remove(collection, row.id);
        }
        await tx.clear();
        clientId = uuidv7(wallClock(), random);
        await tx.setMeta('clientId', clientId);
        await tx.setMeta('schemaVersion', String(options.schemaVersion));
      });
      seq = 0;
      cursor = null;
      clock = createHlcClock({ node: clientId, wallClock });
      setStatus({ lastSyncedAt: null, error: null, paused: null });
    },

    async close() {
      if (closed) return;
      clearTimer();
      setStatus({ started: false });
      closed = true;
      if (current) await current.catch(() => undefined);
      if (opened) await storage.close();
    },
  };
  return engine;
}
