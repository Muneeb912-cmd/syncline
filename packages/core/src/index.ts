// Public API of @syncline/core.

/** Package version. Kept in sync with package.json by the release script and checked by the test suite. */
export const VERSION = '0.0.0';

export { createSyncEngine } from './engine.js';
export type {
  ChangeEvent,
  CollectionConfig,
  PauseReason,
  RejectedEvent,
  SyncEngine,
  SyncEngineOptions,
  SyncEvents,
  SyncResult,
  SyncStatus,
  Write,
} from './engine.js';

export { memoryStorage } from './storage.js';
export type { ConflictRow, OpRow, PageOptions, RecordRow, ShadowRow, StorageAdapter, StorageTx } from './storage.js';

export { fetchTransport } from './transport.js';
export type { FetchLike, FetchResponseLike, FetchTransportOptions, Transport } from './transport.js';

export { isSyncError, syncError } from './errors.js';
export type { SyncError, SyncErrorCode } from './errors.js';

// Building blocks, also used by @syncline/server and by custom backends and adapters.
export { compareHlc, createHlcClock, decodeHlc, encodeHlc } from './hlc.js';
export type { Hlc, HlcClock, HlcClockOptions } from './hlc.js';
export { uuidv7 } from './uuid.js';
export type { RandomBytes } from './random.js';
export { compareVersion, isVersion, nextVersion } from './version.js';
export { applyOp, compact } from './ops.js';
export type { Compaction } from './ops.js';
export { LIMITS, checkFields, cloneJson, isCollectionName, isId, jsonEqual } from './validate.js';
export { backoffDelay } from './backoff.js';
export type { BackoffOptions } from './backoff.js';
export type { Logger, Timers, TimerHandle } from './platform.js';

export { MAX_PULL_LIMIT, MAX_PUSH_OPS, PROTOCOL_VERSION } from './types.js';
export type {
  Change,
  ConflictPolicy,
  Fields,
  Json,
  Op,
  OpKind,
  PullRequest,
  PullResponse,
  PushRequest,
  PushResponse,
  PushResult,
  PushStatus,
  RecordState,
  SyncRecord,
} from './types.js';
