// Action shapes and matchers. Every action is a plain, serializable object with
// `meta.syncline` set to the name of the binding that sent it.

import type { ConflictRow, SyncErrorCode, SyncRecord, SyncStatus, Write } from '@syncline/core';

export interface AnyAction {
  type: string;
  payload?: unknown;
  meta?: unknown;
}

interface Meta {
  syncline: string;
}

/** Make changes. The middleware gives it IDs and a requestId, and answers with a promise. */
export interface WriteAction<Result = unknown> {
  type: string;
  payload: { writes: Write[] };
  meta: Meta & { kind: 'write'; single: boolean; requestId?: string; optimistic?: boolean };
  /** Only for type inference: what `await dispatch(action)` gives. Never set. */
  readonly __result?: Result;
}

/** A change to one collection: the first load, a local write, or data from the server. */
export interface ChangedAction {
  type: string;
  payload: { collection: string; upserted: SyncRecord[]; removed: string[] };
  meta: Meta & { source: 'storage' | 'local' | 'remote' };
}

export interface RejectedAction {
  type: string;
  /** The refused op, and why. Its effect has already been rolled back. */
  payload: { collection: string; recordId: string; kind: 'put' | 'patch' | 'delete'; fields?: { [field: string]: unknown }; code: string; message: string };
  meta: Meta;
}

export interface ConflictAction {
  type: string;
  payload: ConflictRow;
  meta: Meta;
}

export interface SettledAction {
  type: string;
  payload: { requestId: string; error?: { code: SyncErrorCode | 'ERROR'; message: string } };
  meta: Meta;
}

export interface HydratedAction {
  type: string;
  payload: { conflicts: ConflictRow[] };
  meta: Meta;
}

export interface StatusAction {
  type: string;
  payload: SyncStatus;
  meta: Meta;
}

/** True for actions of the binding called `name`, or of any binding, with a type ending in `/kind`. */
function is(action: unknown, kind: string, name?: string): boolean {
  const a = action as { type?: unknown; meta?: { syncline?: unknown } } | null;
  if (!a || !a.meta || typeof a.meta.syncline !== 'string') return false;
  return a.type === `${a.meta.syncline}/${kind}` && (name === undefined || a.meta.syncline === name);
}

/**
 * Matches changes to a collection (or to any), for `extraReducers` and listeners:
 * `builder.addMatcher(isSyncChange('todos'), (state, { payload }) => { ... })`.
 * `name` picks one binding if the store has several.
 */
export function isSyncChange(collection?: string, name?: string): (action: unknown) => action is ChangedAction {
  return (action): action is ChangedAction => is(action, 'changed', name) && (collection === undefined || (action as ChangedAction).payload.collection === collection);
}

/** Matches the server refusing a change. */
export function isSyncRejected(action: unknown): action is RejectedAction {
  return is(action, 'rejected');
}

/** Matches a conflict the app has to resolve (`manual` policy). */
export function isSyncConflict(action: unknown): action is ConflictAction {
  return is(action, 'conflict');
}

/** Matches a write that could not be stored on the device. It has been rolled back. */
export function isSyncWriteFailed(action: unknown): action is SettledAction {
  return is(action, 'settled') && (action as SettledAction).payload.error !== undefined;
}

/** Matches the end of the first load from storage. */
export function isSyncHydrated(action: unknown): action is HydratedAction {
  return is(action, 'hydrated');
}
