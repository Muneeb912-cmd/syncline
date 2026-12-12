// Public API of @syncline/redux.

/** Package version. Kept in sync with package.json by the release script and checked by the test suite. */
export const VERSION = '0.0.0';

export { createSyncRedux } from './binding.js';
export type { Changes, CollectionSelectors, CollectionTypes, NewRecord, SyncDispatch, SyncRedux, SyncReduxOptions, TypedWrite } from './binding.js';
export type { EntityState, SynclineState } from './reducer.js';

export { isSyncChange, isSyncConflict, isSyncHydrated, isSyncRejected, isSyncWriteFailed } from './actions.js';
export type { ChangedAction, ConflictAction, HydratedAction, RejectedAction, SettledAction, WriteAction } from './actions.js';
