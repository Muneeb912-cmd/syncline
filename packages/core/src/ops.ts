// Pure operation logic on the client: applying an op to a local record (rebase) and merging a new
// op into a pending one (compaction, spec §4.2).

import type { Fields, Op } from './types.js';

/**
 * Apply `op` to a record's fields, where `null` means the record does not exist.
 * This is the client's optimistic view. The server's answer may differ, and then replaces it.
 */
export function applyOp(fields: Fields | null, op: Op): Fields | null {
  switch (op.kind) {
    case 'put':
      return { ...(op.fields as Fields) };
    case 'patch':
      return fields ? { ...fields, ...(op.fields as Fields) } : null;
    case 'delete':
      return null;
  }
}

/** What happens to a pending (never sent) op when a new op on the same record arrives. */
export type Compaction =
  | { action: 'append' }
  | { action: 'replace'; op: Op }
  | { action: 'drop' };

/**
 * Merge `next` into `pending`, both for the same record. `pending` has never been sent.
 * The merged op keeps the pending op's opId and seq (its place in the queue, so ops on other
 * records that depend on it stay behind it) and takes the new op's timestamp.
 *
 * `onlyOp` says `pending` is the record's only op in the outbox. A create followed by a delete is
 * dropped only then: if an earlier op was already sent, the server may have the record.
 */
export function compact(pending: Op, next: Op, onlyOp: boolean): Compaction {
  const keep = { opId: pending.opId, seq: pending.seq, baseVersion: pending.baseVersion };
  if (next.kind === 'put') return { action: 'replace', op: { ...next, ...keep } };
  if (next.kind === 'delete') {
    // A create the server never saw, then a delete: nothing to send.
    if (onlyOp && pending.kind === 'put' && pending.baseVersion === null) return { action: 'drop' };
    const { fields: _dropped, ...rest } = next;
    return { action: 'replace', op: { ...rest, ...keep } };
  }
  // next is a patch
  if (pending.kind === 'delete') return { action: 'append' }; // a patch on a deleted record: let the engine reject it
  const fields = { ...(pending.fields as Fields), ...(next.fields as Fields) };
  return { action: 'replace', op: { ...pending, fields, hlc: next.hlc } };
}
