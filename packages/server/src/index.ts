// Public API of @syncline/server.

/** Package version. Kept in sync with package.json by the release script and checked by the test suite. */
export const VERSION = '0.0.0';

export { createSyncServer } from './server.js';
export type {
  ConflictResolver,
  HttpResult,
  Partitions,
  RequestContext,
  Resolution,
  ServerCollectionConfig,
  ServerWrite,
  SyncServer,
  SyncServerOptions,
} from './server.js';

export { memoryStore } from './store.js';
export type { ChangesQuery, ClientRow, ServerMeta, ServerStore, ServerStoreTx, StoredRecord } from './store.js';
export { sqliteStore } from './sqlite.js';
export type { SqliteDatabase, SqliteStatement, SqliteStoreOptions } from './sqlite.js';

export { createFetchHandler, createHttpHandler } from './http.js';
export type { FetchRequestLike, HandlerOptions, NodeRequestLike, NodeResponseLike } from './http.js';

export { httpTarget, runScenario } from './conformance.js';
export type { ConformanceScenario, ConformanceTarget, HttpTargetOptions } from './conformance.js';
