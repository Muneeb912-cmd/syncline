// Wire types for the Syncline protocol, version 1. See spec/PROTOCOL.md.

/** Any JSON value. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A record's data, without its id. Keys must not start with `$` or equal `id`. */
export type Fields = { [key: string]: Json };

/** A record as the app sees it: its id plus its fields. */
export type SyncRecord = { id: string } & Fields;

export type OpKind = 'put' | 'patch' | 'delete';

/** One local change, as stored in the outbox and sent on push (spec §4). */
export interface Op {
  opId: string;
  clientId: string;
  seq: number;
  collection: string;
  recordId: string;
  kind: OpKind;
  /** Present for `put` and `patch`, absent for `delete`. */
  fields?: Fields;
  /** Server version the change was based on, or null if the server never had the record (as far as this client knows). */
  baseVersion: string | null;
  hlc: string;
}

export interface PushRequest {
  protocol: 1;
  schemaVersion: number;
  clientId: string;
  ops: Op[];
}

export type PushStatus = 'applied' | 'merged' | 'duplicate' | 'conflict' | 'rejected';

/** The record's state on the server after an operation (spec §5.3). */
export interface RecordState {
  /** null when the record has never existed on the server. */
  version: string | null;
  deleted: boolean;
  /** Present when `deleted` is false. */
  fields?: Fields;
}

export interface PushResult extends Partial<RecordState> {
  opId: string;
  status: PushStatus;
  /** Present when status is `rejected`. */
  code?: string;
  message?: string;
}

export interface PushResponse {
  results: PushResult[];
  serverHlc: string;
}

export interface PullRequest {
  protocol: 1;
  schemaVersion: number;
  clientId: string;
  cursor: string | null;
  limit: number;
}

export interface Change {
  collection: string;
  id: string;
  version: string;
  deleted: boolean;
  /** Present when `deleted` is false. */
  fields?: Fields;
}

export interface PullResponse {
  changes: Change[];
  cursor: string | null;
  hasMore: boolean;
  serverHlc: string;
}

export type ConflictPolicy = 'lww-field' | 'server-order' | 'server-wins' | 'client-wins' | 'manual';

export const PROTOCOL_VERSION = 1;
export const MAX_PUSH_OPS = 500;
export const MAX_PULL_LIMIT = 1000;
