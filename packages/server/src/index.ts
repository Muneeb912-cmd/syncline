// Public API of @syncline/server.

/** Package version. Kept in sync with package.json by the release script and checked by the test suite. */
export const VERSION = '0.0.0';

export { createSyncServer } from './server.js';
export type { HttpResult, RequestContext, ServerCollectionConfig, StoredRecord, SyncServer, SyncServerOptions } from './server.js';
