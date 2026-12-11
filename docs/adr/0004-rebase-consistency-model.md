# 0004. Rebase pending operations on top of confirmed server state

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D4](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

The UI should show local changes at once (optimistic UI), and still end up exactly at the server's state when the server corrects or rejects a change.

## Options

1. Local writes overwrite records, and server data overwrites them back.
2. Merge server and local changes in place.
3. Keep the confirmed server copy (a shadow) for records with pending ops, and compute the view as the shadow plus pending ops replayed.

## Decision

Option 3, the model Replicache proved.

## Consequences

- Rollback is exact: drop the op and replay the rest.
- Server data never clobbers a pending local change, because the change is replayed on top of it.
- Shadows are kept only for records with pending ops, so the storage overhead stays small.

## Revisit when

—
