# 0008. Tombstones with a retention window, and a reset protocol

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D8](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Offline devices must learn about deletes that happened while they were away, but the server cannot keep tombstones forever.

## Options

1. Hard deletes.
2. Tombstones kept for a retention window (default 30 days), plus `RESET_REQUIRED` for clients whose cursor is older.

## Decision

Option 2. When a delete and an update are concurrent, the delete wins unless the collection sets `resurrectOnUpdate`.

## Consequences

- A reset keeps the outbox, clears the view and shadows, pulls a fresh snapshot and rebases pending ops.
- Backends must store tombstones and the idempotency table for at least the retention window.

## Revisit when

—
