# 0005. Field-level last-writer-wins by HLC as the default conflict policy

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D5](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Two devices can edit the same record while offline. The naive rule (the change that arrives last wins) lets a week-old offline edit overwrite this morning's edit.

## Options

1. Server order: the last op to arrive wins.
2. Client always wins.
3. Field-level last-writer-wins by Hybrid Logical Clock, evaluated on the server.
4. CRDTs for every field.

## Decision

Option 3 as the default. Per-collection policies: `lww-field` (default), `server-wins`, `client-wins`, `server-order` and `manual` (store the conflict and let the app resolve it).

## Consequences

- Edits to different fields of one record both survive.
- The server stores an HLC per field, as a small JSON object per record.
- CRDTs are left as an opt-in field type for later. They cost payload size and server complexity that CRUD apps don't need.
- Open question Q3 in ENGINEERING.md: measure the per-field metadata cost in the Phase 1 simulator.

## Revisit when

An app needs text merging. Then we add a CRDT field type and keep this default.
