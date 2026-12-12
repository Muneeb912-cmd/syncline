// The server side of the Syncline protocol (spec/PROTOCOL.md). It is transport-free: push() and
// pull() take a parsed JSON body and return an HTTP status and body (http.ts puts them behind a
// web server). Data goes through a ServerStore, and every app rule is a hook in the options.

import {
  MAX_PULL_LIMIT,
  MAX_PUSH_OPS,
  PROTOCOL_VERSION,
  checkFields,
  compareHlc,
  compareVersion,
  createHlcClock,
  decodeHlc,
  isCollectionName,
  isId,
  isVersion,
  jsonEqual,
} from '@syncline/core';
import type { Change, ConflictPolicy, Fields, Op, PushResult, PushStatus, RecordState } from '@syncline/core';
import { memoryStore, type ServerMeta, type ServerStore, type ServerStoreTx, type StoredRecord } from './store.js';

type Awaitable<T> = T | Promise<T>;

/** Who is making the request. Authentication happens before the server is called. Add what your hooks need. */
export interface RequestContext {
  userId: string;
}

/**
 * What a custom conflict resolver decides:
 * - `apply`: the op wins, as sent
 * - `ignore`: the stored record wins
 * - `conflict`: nothing is applied, and the client keeps the conflict for the app
 * - `{ fields }`: the record becomes exactly these fields, for example a merge of both
 */
export type Resolution = 'apply' | 'ignore' | 'conflict' | { fields: Fields };

/**
 * Called when an op meets a record that another client changed since the op's `baseVersion`.
 * Other ops apply in arrival order. `current` may be a tombstone (`deleted: true`).
 */
export type ConflictResolver<Ctx extends RequestContext = RequestContext> = (input: { op: Op; current: Readonly<StoredRecord>; ctx: Ctx }) => Awaitable<Resolution>;

export interface ServerCollectionConfig<Ctx extends RequestContext = RequestContext> {
  /** A built-in policy or your own resolver. Default `lww-field`. */
  conflict?: ConflictPolicy | ConflictResolver<Ctx>;
  /** Let a newer `patch` bring back a deleted record (spec §6.1). Default false. */
  resurrectOnUpdate?: boolean;
}

/**
 * Splits the data by who can read it: per user, team, project or tenant. A pull then costs what
 * the user can read and not what the server holds, and losing access removes the records from
 * the user's devices.
 */
export interface Partitions<Ctx extends RequestContext = RequestContext> {
  /**
   * The partition of a record that does not exist yet. It stays there for good: to move a record,
   * delete it and create a new one. Return null to refuse the op. A `delete` op has no fields.
   */
  of: (ctx: Ctx, op: Op) => Awaitable<string | null>;
  /** Every partition this user may read and write. Use `authorize` for read-only access. */
  readable: (ctx: Ctx) => Awaitable<string[]>;
}

export interface SyncServerOptions<Ctx extends RequestContext = RequestContext> {
  collections: { [name: string]: ServerCollectionConfig<Ctx> };
  /** Where data lives. Default: memoryStore(), which keeps nothing after the process ends. */
  store?: ServerStore;
  /** Who can read what. Without it, every authenticated user can read every record. */
  partitions?: Partitions<Ctx>;
  /** May this user apply this op? `current` is null if the record has never existed. Default: yes. */
  authorize?: (ctx: Ctx, op: Op, current: Readonly<StoredRecord> | null) => Awaitable<boolean>;
  /**
   * A finer rule inside a partition: may this user read this record? Decide from the record and
   * the user only, so the answer changes only when the record does. Default: yes.
   */
  canRead?: (ctx: Ctx, record: Readonly<StoredRecord>) => Awaitable<boolean>;
  /** App validation for put and patch. Return a message to reject the op, or null. */
  validate?: (op: Op, ctx: Ctx) => Awaitable<string | null>;
  /** Called after changes are stored, for example to notify other devices. Not part of the transaction. */
  onCommit?: (event: { records: StoredRecord[]; clientId: string }) => void;
  /** Failures behind a 500 answer, and errors thrown by onCommit. Default console.error. */
  onError?: (err: unknown) => void;
  /** Wall clock in milliseconds. Default Date.now. */
  now?: () => number;
  /** Default 1 hour (spec §3.3). */
  maxClockDriftMs?: number;
  /** Default 30 days (spec §8). */
  tombstoneRetentionMs?: number;
  /** Let pruneTombstones() also forget clients that have not pushed for this long. At least the tombstone retention. Default: never. */
  clientRetentionMs?: number;
  /** Requests with a lower schemaVersion get 426 UPGRADE_REQUIRED. Default 1. */
  minSchemaVersion?: number;
}

export interface HttpResult {
  status: number;
  body: unknown;
}

/** A change made by the backend itself. */
export type ServerWrite =
  | { kind: 'put' | 'patch'; collection: string; id: string; fields: Fields; partition?: string }
  | { kind: 'delete'; collection: string; id: string };

export interface SyncServer<Ctx extends RequestContext = RequestContext> {
  push(body: unknown, ctx: Ctx): Promise<HttpResult>;
  pull(body: unknown, ctx: Ctx): Promise<HttpResult>;
  /**
   * Change records from the backend: admin tools, jobs, webhooks. All writes are stored or none,
   * they win over earlier client writes, and they reach every client on its next pull. `authorize`
   * and `validate` are not called. With partitions, a write that creates a record needs `partition`.
   */
  write(writes: ServerWrite[]): Promise<RecordState[]>;
  /** Remove tombstones older than the retention window. Call it on a schedule. Returns how many were removed. */
  pruneTombstones(): Promise<number>;
  /** Every stored record, including tombstones, in version order. For tests and inspection. */
  records(): Promise<StoredRecord[]>;
}

// ---------------------------------------------------------------------------------------------

const error = (status: number, code: string, message: string): HttpResult => ({ status, body: { code, message } });

function isPlainObject(v: unknown): v is { [k: string]: unknown } {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const KINDS = ['put', 'patch', 'delete'];
/** Client id of writes made by the backend. No device may use it. */
const SERVER_CLIENT = 'server';

function stateOf(rec: StoredRecord | null): RecordState {
  if (!rec) return { version: null, deleted: true };
  return rec.deleted ? { version: String(rec.version), deleted: true } : { version: String(rec.version), deleted: false, fields: { ...rec.fields } };
}

/** Check the parts of a request every endpoint shares. Returns an error result, or null. */
function checkEnvelope(body: unknown, minSchemaVersion: number): HttpResult | null {
  if (!isPlainObject(body)) return error(400, 'BAD_REQUEST', 'body must be a JSON object');
  if (body.protocol !== PROTOCOL_VERSION) return error(400, 'BAD_REQUEST', `unsupported protocol ${String(body.protocol)}`);
  if (!Number.isInteger(body.schemaVersion) || (body.schemaVersion as number) < 1) return error(400, 'BAD_REQUEST', 'schemaVersion must be a positive integer');
  if ((body.schemaVersion as number) < minSchemaVersion) return error(426, 'UPGRADE_REQUIRED', `schemaVersion ${String(body.schemaVersion)} is no longer supported`);
  if (!isId(body.clientId) || body.clientId === SERVER_CLIENT) return error(400, 'BAD_REQUEST', 'clientId must be a string of 1-128 characters, not "server"');
  return null;
}

/** A short fingerprint of the partitions a cursor was made for. It detects changes; it is not a security check. */
function fingerprint(partitions: string[]): string {
  const text = JSON.stringify(partitions.slice().sort());
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}

interface ParsedCursor {
  /** Changes with a version above this are returned. */
  since: number;
  /** For a snapshot (a pull that began at null): the server's head version when it began. */
  snapshotStart: number | null;
  /** Fingerprint of the partitions the user could read, or `''` without partitions. */
  tag: string;
}

/**
 * Cursors are "<version>", or "s<start>.<version>" while a snapshot is still paging, then
 * "~<tag>" when the server has partitions. A snapshot may skip tombstones of records deleted
 * before it began (the client removes what it did not see), but must deliver later deletes: a
 * record returned live on an earlier page may have been deleted since (spec §7.3, §8).
 */
function parseCursor(cursor: string): ParsedCursor | null {
  const m = /^(?:s(0|[1-9][0-9]*)\.)?(0|[1-9][0-9]*)(?:~([0-9a-z]+))?$/.exec(cursor);
  return m ? { since: Number(m[2]), snapshotStart: m[1] === undefined ? null : Number(m[1]), tag: m[3] ?? '' } : null;
}

type CollectionConfig<Ctx extends RequestContext> = Required<ServerCollectionConfig<Ctx>>;

interface Outcome {
  status: PushStatus;
  rec: StoredRecord | null;
  changed: boolean;
}

export function createSyncServer<Ctx extends RequestContext = RequestContext>(options: SyncServerOptions<Ctx>): SyncServer<Ctx> {
  const store = options.store ?? memoryStore();
  const now = options.now ?? (() => Date.now());
  const onError = options.onError ?? ((err: unknown) => (globalThis as { console?: { error(...args: unknown[]): void } }).console?.error('syncline server:', err));
  const maxDrift = options.maxClockDriftMs ?? 60 * 60 * 1000;
  const retention = options.tombstoneRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
  const minSchemaVersion = options.minSchemaVersion ?? 1;
  const collections = new Map<string, CollectionConfig<Ctx>>();
  for (const name of Object.keys(options.collections)) {
    if (!isCollectionName(name)) throw new Error(`syncline server: invalid collection name "${name}"`);
    collections.set(name, { conflict: 'lww-field', resurrectOnUpdate: false, ...options.collections[name] });
  }
  const clock = createHlcClock({ node: 'server', wallClock: now });

  /** The timestamp the server uses for an op: its own, if the client's clock is too far ahead. */
  function effectiveHlc(hlc: string): string {
    const h = decodeHlc(hlc);
    if (!h || h.physical > now() + maxDrift) return clock.now();
    clock.receive(hlc);
    return hlc;
  }

  function checkOp(op: Op): string | null {
    if (!KINDS.includes(op.kind)) return 'kind must be put, patch or delete';
    if (!isId(op.recordId)) return 'recordId must be a string of 1-128 characters';
    if (!(op.baseVersion === null || isVersion(op.baseVersion))) return 'baseVersion must be null or a version string';
    if (!decodeHlc(op.hlc)) return 'hlc is malformed';
    if (op.kind === 'delete') return op.fields === undefined ? null : 'delete must not have fields';
    return checkFields(op.fields);
  }

  function fresh(op: Op, partition: string, fields: Fields, h: string): StoredRecord {
    const fieldHlc: { [k: string]: string } = {};
    for (const k of Object.keys(fields)) fieldHlc[k] = h;
    return { collection: op.collection, id: op.recordId, partition, fields: { ...fields }, deleted: false, version: 0, fieldHlc, deleteHlc: null, lastClientId: op.clientId, deletedAt: null };
  }

  /** Apply one op under its collection's policy (spec §6). `existing` is never modified. */
  async function apply(op: Op, stored: StoredRecord | null, partition: string, h: string, ctx: Ctx | null): Promise<Outcome> {
    const cfg = collections.get(op.collection) as CollectionConfig<Ctx>;
    let policy: ConflictPolicy = typeof cfg.conflict === 'function' ? 'server-order' : cfg.conflict;
    const fields = (op.fields ?? {}) as Fields;

    const changedSince = stored !== null && compareVersion(String(stored.version), op.baseVersion) > 0 && stored.lastClientId !== op.clientId;
    if (changedSince && ctx !== null) {
      let resolution: Resolution | null = null;
      if (typeof cfg.conflict === 'function') resolution = await cfg.conflict({ op, current: stored, ctx });
      else if (policy === 'server-wins') resolution = 'ignore';
      else if (policy === 'manual') resolution = 'conflict';

      if (resolution === 'ignore') return { status: 'merged', rec: stored, changed: false };
      if (resolution === 'conflict') return { status: 'conflict', rec: stored, changed: false };
      if (resolution === 'apply') policy = 'client-wins';
      else if (resolution !== null) {
        const problem = isPlainObject(resolution) ? checkFields(resolution.fields) : 'unknown resolution';
        if (problem) throw new Error(`syncline server: conflict resolver for "${op.collection}" returned a bad result: ${problem}`);
        if (!stored.deleted && jsonEqual(stored.fields, resolution.fields)) return { status: 'merged', rec: stored, changed: false };
        return { status: 'merged', rec: fresh(op, partition, resolution.fields, h), changed: true };
      }
    }
    // Only lww-field compares timestamps; the other policies apply in arrival order.
    const wins = (previous: string | null | undefined) => policy !== 'lww-field' || previous === undefined || previous === null || h > previous;

    if (op.kind === 'delete') {
      if (!stored) return { status: 'applied', rec: { ...fresh(op, partition, {}, h), deleted: true, deleteHlc: h, deletedAt: now() }, changed: true };
      const deleteHlc = stored.deleteHlc !== null && stored.deleteHlc > h ? stored.deleteHlc : h;
      if (stored.deleted) return deleteHlc === stored.deleteHlc ? { status: 'applied', rec: stored, changed: false } : { status: 'applied', rec: { ...stored, deleteHlc }, changed: true };
      return { status: 'applied', rec: { ...stored, deleted: true, fields: {}, deleteHlc, deletedAt: now() }, changed: true };
    }

    if (!stored) {
      if (op.kind === 'patch') return { status: 'merged', rec: null, changed: false };
      return { status: 'applied', rec: fresh(op, partition, fields, h), changed: true };
    }

    if (stored.deleted) {
      const mayResurrect = op.kind === 'put' || policy === 'client-wins' || cfg.resurrectOnUpdate;
      if (mayResurrect && wins(stored.deleteHlc)) return { status: 'applied', rec: fresh(op, partition, fields, h), changed: true };
      return { status: 'merged', rec: stored, changed: false };
    }

    // A live record: write each field that wins; a put also removes fields it does not list.
    const rec: StoredRecord = { ...stored, fields: { ...stored.fields }, fieldHlc: { ...stored.fieldHlc } };
    // Own properties only: a field may be called "constructor".
    const lastWrite = (f: string) => (Object.prototype.hasOwnProperty.call(rec.fieldHlc, f) ? rec.fieldHlc[f] : null);
    let changed = false;
    let lost = false;
    for (const f of Object.keys(fields)) {
      if (wins(lastWrite(f))) {
        rec.fields[f] = fields[f] as Fields[string];
        rec.fieldHlc[f] = h;
        changed = true;
      } else lost = true;
    }
    if (op.kind === 'put') {
      for (const f of Object.keys(rec.fields)) {
        if (Object.prototype.hasOwnProperty.call(fields, f)) continue;
        if (wins(lastWrite(f))) {
          delete rec.fields[f];
          rec.fieldHlc[f] = h;
          changed = true;
        } else lost = true;
      }
    }
    return { status: lost ? 'merged' : 'applied', rec: changed ? rec : stored, changed };
  }

  /** What a user may see. `scope` is null when the server has no partitions. */
  async function readScope(ctx: Ctx): Promise<{ partitions: string[] | null; tag: string }> {
    if (!options.partitions) return { partitions: null, tag: '' };
    const partitions = Array.from(new Set(await options.partitions.readable(ctx)));
    return { partitions, tag: fingerprint(partitions) };
  }

  /** Load the shared counters, and move this process's clock past every timestamp already used. */
  async function beginWrite(tx: ServerStoreTx): Promise<ServerMeta> {
    const meta = await tx.getMeta();
    const last = clock.last();
    if (meta.hlc !== null && (last === null || compareHlc(meta.hlc, last) > 0)) clock.receive(meta.hlc);
    return meta;
  }

  async function save(tx: ServerStoreTx, meta: ServerMeta, rec: StoredRecord, clientId: string): Promise<StoredRecord> {
    const saved = { ...rec, version: ++meta.head, lastClientId: clientId };
    await tx.putRecord(saved);
    return saved;
  }

  function committed(records: StoredRecord[], clientId: string) {
    if (!options.onCommit || records.length === 0) return;
    try {
      options.onCommit({ records, clientId });
    } catch (err) {
      onError(err);
    }
  }

  async function handlePush(body: unknown, ctx: Ctx): Promise<HttpResult> {
    const bad = checkEnvelope(body, minSchemaVersion);
    if (bad) return bad;
    const req = body as { clientId: string; ops: unknown };
    if (!Array.isArray(req.ops) || req.ops.length === 0) return error(400, 'BAD_REQUEST', 'ops must be a non-empty array');
    if (req.ops.length > MAX_PUSH_OPS) return error(413, 'TOO_LARGE', `at most ${MAX_PUSH_OPS} ops per push`);

    let lastSeqInRequest = 0;
    for (const raw of req.ops) {
      if (!isPlainObject(raw) || !isId(raw.opId)) return error(400, 'BAD_REQUEST', 'every op needs an opId');
      if (raw.clientId !== req.clientId) return error(400, 'BAD_REQUEST', 'op.clientId must equal clientId');
      if (!Number.isSafeInteger(raw.seq) || (raw.seq as number) < 1 || (raw.seq as number) <= lastSeqInRequest) return error(400, 'BAD_REQUEST', 'op.seq must be a positive integer, strictly increasing');
      lastSeqInRequest = raw.seq as number;
    }
    const ops = req.ops as Op[];
    const { partitions } = await readScope(ctx);
    const inScope = (partition: string) => partitions === null || partitions.includes(partition);

    /** The state to answer with: never more than the user may read (spec §11). */
    async function visibleState(rec: StoredRecord | null): Promise<RecordState> {
      if (!rec || !inScope(rec.partition)) return stateOf(null);
      if (!rec.deleted && options.canRead && !(await options.canRead(ctx, rec))) return { version: String(rec.version), deleted: true };
      return stateOf(rec);
    }

    // One transaction for the whole request: if anything fails, nothing was applied and the
    // client's retry starts clean.
    const changed: StoredRecord[] = [];
    const result = await store.transaction('write', async (tx): Promise<HttpResult> => {
      const meta = await beginWrite(tx);
      const client = (await tx.getClient(req.clientId)) ?? { clientId: req.clientId, userId: ctx.userId, lastSeq: 0, lastPushAt: 0 };
      if (client.userId !== ctx.userId) return error(403, 'FORBIDDEN', 'clientId belongs to another user');

      async function process(op: Op): Promise<PushResult> {
        const reject = (code: string, message: string): PushResult => ({ opId: op.opId, status: 'rejected', code, message });
        if (op.seq <= client.lastSeq) {
          const known = typeof op.collection === 'string' && isId(op.recordId) ? await tx.getRecord(op.collection, op.recordId) : null;
          return { opId: op.opId, status: 'duplicate', ...(await visibleState(known)) };
        }
        client.lastSeq = op.seq; // rejected ops count as processed too (spec §5.2)

        if (!isCollectionName(op.collection) || !collections.has(op.collection)) return reject('UNKNOWN_COLLECTION', `unknown collection "${String(op.collection).slice(0, 64)}"`);
        const problem = checkOp(op) ?? (op.kind !== 'delete' && options.validate ? await options.validate(op, ctx) : null);
        if (problem) return reject('VALIDATION', problem);

        const stored = await tx.getRecord(op.collection, op.recordId);
        let partition = stored ? stored.partition : '';
        if (!stored && options.partitions && op.kind !== 'patch') {
          const chosen = await options.partitions.of(ctx, op);
          // Deleting a record that never existed, in no particular partition: nothing to store.
          if (chosen === null && op.kind === 'delete') return { opId: op.opId, status: 'applied', ...stateOf(null) };
          if (chosen === null) return reject('FORBIDDEN', 'not allowed');
          partition = chosen;
        }
        if ((stored || op.kind !== 'patch') && !inScope(partition)) return reject('FORBIDDEN', 'not allowed');
        if (options.authorize && !(await options.authorize(ctx, op, stored))) return reject('FORBIDDEN', 'not allowed');

        const outcome = await apply(op, stored, partition, effectiveHlc(op.hlc), ctx);
        let rec = outcome.rec;
        if (outcome.changed && rec) changed.push((rec = await save(tx, meta, rec, op.clientId)));
        return { opId: op.opId, status: outcome.status, ...(await visibleState(rec)) };
      }

      const results: PushResult[] = [];
      for (const op of ops) results.push(await process(op));
      const serverHlc = clock.now();
      client.lastPushAt = now();
      await tx.putClient(client);
      await tx.setMeta({ ...meta, hlc: serverHlc });
      return { status: 200, body: { results, serverHlc } };
    });
    committed(changed, req.clientId);
    return result;
  }

  async function handlePull(body: unknown, ctx: Ctx): Promise<HttpResult> {
    const bad = checkEnvelope(body, minSchemaVersion);
    if (bad) return bad;
    const req = body as { clientId: string; cursor: unknown; limit: unknown };
    const sent = typeof req.cursor === 'string' ? parseCursor(req.cursor) : null;
    if (req.cursor !== null && !sent) return error(400, 'BAD_REQUEST', 'cursor must be null or a cursor from this server');
    if (!Number.isInteger(req.limit) || (req.limit as number) < 1 || (req.limit as number) > MAX_PULL_LIMIT) return error(400, 'BAD_REQUEST', `limit must be 1-${MAX_PULL_LIMIT}`);
    const limit = req.limit as number;
    const { partitions, tag } = await readScope(ctx);

    return store.transaction('read', async (tx): Promise<HttpResult> => {
      const client = await tx.getClient(req.clientId);
      if (client && client.userId !== ctx.userId) return error(403, 'FORBIDDEN', 'clientId belongs to another user');
      const meta = await tx.getMeta();
      const { since, snapshotStart } = sent ?? { since: 0, snapshotStart: meta.head };
      const snapshot = snapshotStart !== null;

      // The user can read other partitions than before: start over, which adds what is new and
      // removes what is no longer theirs.
      if (sent && sent.tag !== tag) return error(409, 'RESET_REQUIRED', 'access changed; pull from null');
      // The database is behind the client, for example restored from a backup.
      if (since > meta.head) return error(409, 'RESET_REQUIRED', 'cursor is ahead of the server; pull from null');
      // A normal cursor older than a removed tombstone may have missed that delete. A snapshot only
      // misses one if a tombstone newer than its start was removed while it was paging.
      if ((snapshotStart ?? since) < meta.prunedVersion) return error(409, 'RESET_REQUIRED', 'cursor is older than retained tombstones; pull from null');

      const changes: Change[] = [];
      let position = since;
      let hasMore = true;
      // Old tombstones in a snapshot are skipped, so read on until the page is full. Stop after a
      // few reads even so: one request must not scan the whole database.
      for (let reads = 0; hasMore && changes.length < limit && reads < 10; reads++) {
        const wanted = limit - changes.length;
        const rows = await tx.listChanges({ after: position, limit: wanted + 1, partitions });
        hasMore = rows.length > wanted;
        for (const rec of hasMore ? rows.slice(0, wanted) : rows) {
          position = rec.version;
          // A record this user may not read looks deleted, so a device that still has it removes it.
          const gone = rec.deleted || (options.canRead !== undefined && !(await options.canRead(ctx, rec)));
          if (gone && snapshot && rec.version <= (snapshotStart as number)) continue;
          changes.push({ collection: rec.collection, id: rec.id, version: String(rec.version), deleted: gone, ...(gone ? {} : { fields: rec.fields }) });
        }
      }
      if (!hasMore) position = meta.head;
      const cursor = `${hasMore && snapshot ? `s${snapshotStart as number}.` : ''}${position}${tag ? `~${tag}` : ''}`;
      return { status: 200, body: { changes, cursor, hasMore, serverHlc: clock.now() } };
    });
  }

  /** Answer 500 when a hook or the store fails: the client keeps its ops and retries. */
  const guard = (handler: (body: unknown, ctx: Ctx) => Promise<HttpResult>) => async (body: unknown, ctx: Ctx) => {
    try {
      return await handler(body, ctx);
    } catch (err) {
      onError(err);
      return error(500, 'INTERNAL', 'internal error');
    }
  };

  return {
    push: guard(handlePush),
    pull: guard(handlePull),

    async write(writes) {
      const changed: StoredRecord[] = [];
      const states = await store.transaction('write', async (tx) => {
        const meta = await beginWrite(tx);
        const out: RecordState[] = [];
        for (const w of writes) {
          const op: Op = {
            opId: SERVER_CLIENT, clientId: SERVER_CLIENT, seq: 1, collection: w.collection, recordId: w.id, kind: w.kind,
            ...(w.kind === 'delete' ? {} : { fields: w.fields }), baseVersion: null, hlc: clock.now(),
          };
          const problem = collections.has(w.collection) ? checkOp(op) : `unknown collection "${w.collection}"`;
          if (problem) throw new Error(`syncline server: ${problem}`);
          const stored = await tx.getRecord(w.collection, w.id);
          const partition = stored ? stored.partition : w.kind === 'delete' ? undefined : (w.partition ?? (options.partitions ? undefined : ''));
          if (partition === undefined) {
            if (w.kind === 'put') throw new Error(`syncline server: creating "${w.collection}/${w.id}" needs a partition`);
            out.push(stateOf(null)); // patch or delete of a record that does not exist
            continue;
          }
          const outcome = await apply(op, stored, partition, op.hlc, null);
          let rec = outcome.rec;
          if (outcome.changed && rec) changed.push((rec = await save(tx, meta, rec, SERVER_CLIENT)));
          out.push(stateOf(rec));
        }
        await tx.setMeta({ ...meta, hlc: clock.now() });
        return out;
      });
      committed(changed, SERVER_CLIENT);
      return states;
    },

    pruneTombstones: () =>
      store.transaction('write', async (tx) => {
        const { count, maxVersion } = await tx.deleteTombstones(now() - retention);
        if (count > 0) {
          const meta = await tx.getMeta();
          await tx.setMeta({ ...meta, prunedVersion: Math.max(meta.prunedVersion, maxVersion) });
        }
        if (options.clientRetentionMs !== undefined) await tx.deleteClients(now() - Math.max(options.clientRetentionMs, retention));
        return count;
      }),

    records: () => store.transaction('read', (tx) => tx.listChanges({ after: 0, limit: Number.MAX_SAFE_INTEGER, partitions: null })),
  };
}
