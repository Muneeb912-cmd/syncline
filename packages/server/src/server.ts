// Reference implementation of the server side of the Syncline protocol (spec/PROTOCOL.md).
// It keeps data in memory and is transport-free: push() and pull() take a parsed JSON body and
// return an HTTP status and body. Phase 2 puts it behind node:http with node:sqlite storage.

import {
  MAX_PULL_LIMIT,
  MAX_PUSH_OPS,
  PROTOCOL_VERSION,
  checkFields,
  compareVersion,
  createHlcClock,
  decodeHlc,
  isCollectionName,
  isId,
  isVersion,
} from '@syncline/core';
import type { Change, ConflictPolicy, Fields, Op, PushResult, PushStatus, RecordState } from '@syncline/core';

export interface ServerCollectionConfig {
  /** Default `lww-field`. */
  conflict?: ConflictPolicy;
  /** Let a newer `patch` bring back a deleted record (spec §6.1). Default false. */
  resurrectOnUpdate?: boolean;
}

/** Who is making the request. Authentication happens before the server is called. */
export interface RequestContext {
  userId: string;
}

/** A record as the server stores it. */
export interface StoredRecord {
  collection: string;
  id: string;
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

export interface SyncServerOptions {
  collections: { [name: string]: ServerCollectionConfig };
  /** Wall clock in milliseconds. Default Date.now. */
  now?: () => number;
  /** Default 1 hour (spec §3.3). */
  maxClockDriftMs?: number;
  /** Default 30 days (spec §8). */
  tombstoneRetentionMs?: number;
  /** Requests with a lower schemaVersion get 426 UPGRADE_REQUIRED. Default 1. */
  minSchemaVersion?: number;
  /** May this user apply this op? `current` is null if the record has never existed. Default: yes. */
  authorize?: (ctx: RequestContext, op: Op, current: Readonly<StoredRecord> | null) => boolean;
  /** May this user read this record? Applied on pull. Default: yes. */
  canRead?: (ctx: RequestContext, record: Readonly<StoredRecord>) => boolean;
  /** App validation for put and patch. Return a message to reject the op, or null. */
  validate?: (op: Op) => string | null;
}

export interface HttpResult {
  status: number;
  body: unknown;
}

export interface SyncServer {
  push(body: unknown, ctx: RequestContext): Promise<HttpResult>;
  pull(body: unknown, ctx: RequestContext): Promise<HttpResult>;
  /** Remove tombstones older than the retention window. Returns how many were removed. */
  pruneTombstones(): number;
  /** Every stored record, including tombstones, in version order. For tests and inspection. */
  records(): StoredRecord[];
}

// ---------------------------------------------------------------------------------------------

const error = (status: number, code: string, message: string): HttpResult => ({ status, body: { code, message } });

function isPlainObject(v: unknown): v is { [k: string]: unknown } {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const KINDS = ['put', 'patch', 'delete'];
const key = (collection: string, id: string) => `${collection}\u0000${id}`;

function stateOf(rec: StoredRecord | undefined): RecordState {
  if (!rec) return { version: null, deleted: true };
  return rec.deleted ? { version: String(rec.version), deleted: true } : { version: String(rec.version), deleted: false, fields: { ...rec.fields } };
}

/** Check the parts of a request every endpoint shares. Returns an error result, or null. */
function checkEnvelope(body: unknown, minSchemaVersion: number): HttpResult | null {
  if (!isPlainObject(body)) return error(400, 'BAD_REQUEST', 'body must be a JSON object');
  if (body.protocol !== PROTOCOL_VERSION) return error(400, 'BAD_REQUEST', `unsupported protocol ${String(body.protocol)}`);
  if (!Number.isInteger(body.schemaVersion) || (body.schemaVersion as number) < 1) return error(400, 'BAD_REQUEST', 'schemaVersion must be a positive integer');
  if ((body.schemaVersion as number) < minSchemaVersion) return error(426, 'UPGRADE_REQUIRED', `schemaVersion ${String(body.schemaVersion)} is no longer supported`);
  if (!isId(body.clientId)) return error(400, 'BAD_REQUEST', 'clientId must be a string of 1-128 characters');
  return null;
}

interface ParsedCursor {
  /** Changes with a version above this are returned. */
  since: number;
  /** For a snapshot (a pull that began at null): the server's head version when it began. */
  snapshotStart: number | null;
}

/**
 * Cursors are "<version>", or "s<start>.<version>" while a snapshot is still paging. A snapshot
 * may skip tombstones of records deleted before it began (the client removes what it did not
 * see), but must deliver later deletes: a record returned live on an earlier page may have been
 * deleted since (spec §7.3, §8).
 */
function parseCursor(cursor: unknown, head: number): ParsedCursor | null {
  if (cursor === null) return { since: 0, snapshotStart: head };
  if (typeof cursor !== 'string') return null;
  const m = /^s(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(cursor);
  if (m) return { since: Number(m[2]), snapshotStart: Number(m[1]) };
  return isVersion(cursor) ? { since: Number(cursor), snapshotStart: null } : null;
}

export function createSyncServer(options: SyncServerOptions): SyncServer {
  const now = options.now ?? (() => Date.now());
  const maxDrift = options.maxClockDriftMs ?? 60 * 60 * 1000;
  const retention = options.tombstoneRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
  const minSchemaVersion = options.minSchemaVersion ?? 1;
  const collections: { [name: string]: Required<ServerCollectionConfig> } = {};
  for (const name of Object.keys(options.collections)) {
    if (!isCollectionName(name)) throw new Error(`syncline server: invalid collection name "${name}"`);
    collections[name] = { conflict: 'lww-field', resurrectOnUpdate: false, ...options.collections[name] };
  }

  const clock = createHlcClock({ node: 'server', wallClock: now });
  const store = new Map<string, StoredRecord>();
  const clients = new Map<string, { userId: string; lastSeq: number }>();
  let head = 0; // highest version assigned
  let prunedVersion = 0; // highest version of a removed tombstone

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

  /**
   * Apply one op under its collection's policy (spec §6). Mutates `rec` in place, or returns a
   * new record. Returns the status and whether stored state changed.
   */
  function apply(op: Op, existing: StoredRecord | undefined, h: string): { status: PushStatus; rec: StoredRecord | undefined; changed: boolean } {
    const cfg = collections[op.collection] as Required<ServerCollectionConfig>;
    const policy = cfg.conflict;
    const fields = (op.fields ?? {}) as Fields;

    if (policy === 'server-wins' || policy === 'manual') {
      const changedSince = existing !== undefined && compareVersion(String(existing.version), op.baseVersion) > 0 && existing.lastClientId !== op.clientId;
      if (changedSince) return { status: policy === 'manual' ? 'conflict' : 'merged', rec: existing, changed: false };
    }
    // Only lww-field compares timestamps; the other policies apply in arrival order.
    const wins = (previous: string | null | undefined) => policy !== 'lww-field' || previous === undefined || previous === null || h > previous;

    const fresh = (f: Fields): StoredRecord => {
      const fieldHlc: { [k: string]: string } = {};
      for (const k of Object.keys(f)) fieldHlc[k] = h;
      return { collection: op.collection, id: op.recordId, fields: { ...f }, deleted: false, version: 0, fieldHlc, deleteHlc: null, lastClientId: op.clientId, deletedAt: null };
    };

    if (op.kind === 'delete') {
      if (!existing) {
        const tomb = fresh({});
        tomb.deleted = true;
        tomb.deleteHlc = h;
        tomb.deletedAt = now();
        return { status: 'applied', rec: tomb, changed: true };
      }
      if (existing.deleted) {
        if (existing.deleteHlc !== null && existing.deleteHlc >= h) return { status: 'applied', rec: existing, changed: false };
        existing.deleteHlc = h;
        return { status: 'applied', rec: existing, changed: true };
      }
      existing.deleted = true;
      existing.fields = {};
      existing.deleteHlc = existing.deleteHlc !== null && existing.deleteHlc > h ? existing.deleteHlc : h;
      existing.deletedAt = now();
      return { status: 'applied', rec: existing, changed: true };
    }

    if (!existing) {
      if (op.kind === 'patch') return { status: 'merged', rec: undefined, changed: false };
      return { status: 'applied', rec: fresh(fields), changed: true };
    }

    if (existing.deleted) {
      const mayResurrect = op.kind === 'put' || policy === 'client-wins' || cfg.resurrectOnUpdate;
      if (mayResurrect && wins(existing.deleteHlc)) {
        const rec = fresh(fields);
        return { status: 'applied', rec, changed: true };
      }
      return { status: 'merged', rec: existing, changed: false };
    }

    // A live record: write each field that wins; a put also removes fields it does not list.
    let changed = false;
    let lost = false;
    for (const f of Object.keys(fields)) {
      if (wins(existing.fieldHlc[f])) {
        existing.fields[f] = fields[f] as Fields[string];
        existing.fieldHlc[f] = h;
        changed = true;
      } else lost = true;
    }
    if (op.kind === 'put') {
      for (const f of Object.keys(existing.fields)) {
        if (f in fields) continue;
        if (wins(existing.fieldHlc[f])) {
          delete existing.fields[f];
          existing.fieldHlc[f] = h;
          changed = true;
        } else lost = true;
      }
    }
    return { status: lost ? 'merged' : 'applied', rec: existing, changed };
  }

  async function push(body: unknown, ctx: RequestContext): Promise<HttpResult> {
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

    let client = clients.get(req.clientId);
    if (client && client.userId !== ctx.userId) return error(403, 'FORBIDDEN', 'clientId belongs to another user');
    if (!client) clients.set(req.clientId, (client = { userId: ctx.userId, lastSeq: 0 }));

    const results: PushResult[] = [];
    for (const op of req.ops as Op[]) {
      const k = key(String(op.collection), String(op.recordId));
      if (op.seq <= client.lastSeq) {
        results.push({ opId: op.opId, status: 'duplicate', ...stateOf(store.get(k)) });
        continue;
      }
      client.lastSeq = op.seq; // rejected ops count as processed too (spec §5.2)

      if (!isCollectionName(op.collection) || !collections[op.collection]) {
        results.push({ opId: op.opId, status: 'rejected', code: 'UNKNOWN_COLLECTION', message: `unknown collection "${String(op.collection).slice(0, 64)}"` });
        continue;
      }
      const problem = checkOp(op) ?? (op.kind !== 'delete' && options.validate ? options.validate(op) : null);
      if (problem) {
        results.push({ opId: op.opId, status: 'rejected', code: 'VALIDATION', message: problem });
        continue;
      }
      const existing = store.get(k);
      if (options.authorize && !options.authorize(ctx, op, existing ?? null)) {
        results.push({ opId: op.opId, status: 'rejected', code: 'FORBIDDEN', message: 'not allowed' });
        continue;
      }
      // Work on a copy, so a failed apply never leaves a half-changed record.
      const draft = existing ? { ...existing, fields: { ...existing.fields }, fieldHlc: { ...existing.fieldHlc } } : undefined;
      const outcome = apply(op, draft, effectiveHlc(op.hlc));
      if (outcome.changed && outcome.rec) {
        outcome.rec.version = ++head;
        outcome.rec.lastClientId = op.clientId;
        store.set(k, outcome.rec);
      }
      results.push({ opId: op.opId, status: outcome.status, ...stateOf(outcome.changed ? outcome.rec : existing) });
    }
    return { status: 200, body: { results, serverHlc: clock.now() } };
  }

  async function pull(body: unknown, ctx: RequestContext): Promise<HttpResult> {
    const bad = checkEnvelope(body, minSchemaVersion);
    if (bad) return bad;
    const req = body as { clientId: string; cursor: unknown; limit: unknown };
    const parsed = parseCursor(req.cursor, head);
    if (!parsed) return error(400, 'BAD_REQUEST', 'cursor must be null or a cursor from this server');
    if (!Number.isInteger(req.limit) || (req.limit as number) < 1 || (req.limit as number) > MAX_PULL_LIMIT) return error(400, 'BAD_REQUEST', `limit must be 1-${MAX_PULL_LIMIT}`);
    const client = clients.get(req.clientId);
    if (client && client.userId !== ctx.userId) return error(403, 'FORBIDDEN', 'clientId belongs to another user');

    const { since, snapshotStart } = parsed;
    const snapshot = snapshotStart !== null;
    // A normal cursor older than a removed tombstone may have missed that delete. A snapshot only
    // misses one if a tombstone newer than its start was removed while it was paging.
    const resetAt = snapshot ? (snapshotStart as number) : since;
    if (resetAt < prunedVersion) return error(409, 'RESET_REQUIRED', 'cursor is older than retained tombstones; pull from null');

    const candidates = Array.from(store.values())
      .filter((r) => r.version > since)
      .sort((a, b) => a.version - b.version);
    const limit = req.limit as number;
    const changes: Change[] = [];
    let examined = 0;
    for (const rec of candidates) {
      if (changes.length === limit) break;
      examined++;
      if (snapshot && rec.deleted && rec.version <= (snapshotStart as number)) continue; // deleted before the snapshot began
      if (options.canRead && !options.canRead(ctx, rec)) continue;
      const state = stateOf(rec);
      changes.push({ collection: rec.collection, id: rec.id, version: state.version as string, deleted: state.deleted, ...(state.fields ? { fields: state.fields } : {}) });
    }
    const hasMore = examined < candidates.length;
    const last = examined > 0 ? (candidates[examined - 1] as StoredRecord).version : since;
    const position = hasMore ? last : Math.max(head, since);
    const cursor = hasMore && snapshot ? `s${snapshotStart as number}.${position}` : String(position);
    return { status: 200, body: { changes, cursor, hasMore, serverHlc: clock.now() } };
  }

  return {
    push,
    pull,
    pruneTombstones() {
      const cutoff = now() - retention;
      let removed = 0;
      for (const [k, rec] of store) {
        if (rec.deleted && rec.deletedAt !== null && rec.deletedAt <= cutoff) {
          store.delete(k);
          if (rec.version > prunedVersion) prunedVersion = rec.version;
          removed++;
        }
      }
      return removed;
    },
    records() {
      return Array.from(store.values())
        .sort((a, b) => a.version - b.version)
        .map((r) => ({ ...r, fields: { ...r.fields }, fieldHlc: { ...r.fieldHlc } }));
    },
  };
}

