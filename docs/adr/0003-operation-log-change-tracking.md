# 0003. Track changes with an operation log (outbox)

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D3](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

The client must know what changed locally, push it once, and roll it back if the server rejects it.

## Options

1. Dirty flags per record (WatermelonDB style).
2. Diff snapshots of records.
3. An append-only log of operations (`put`, `patch`, `delete`).

## Decision

Option 3.

## Consequences

- Ops keep the user's intent (which fields changed), which field-level conflict handling needs (ADR 0005).
- Each op has an `opId`, so pushes are idempotent.
- The log can be compacted: consecutive patches merge, and a create followed by a delete cancels out.
- Dirty flags lose intent, and diffs are slow and ambiguous.

## Revisit when

—
