# 0007. Client-generated UUIDv7 record IDs

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D7](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Records created offline need an ID right away, so other records can reference them before the first sync.

## Options

1. Server-assigned IDs (needs a round trip and ID remapping after sync).
2. Random UUIDv4.
3. Time-ordered UUIDv7 (RFC 9562), generated on the client.

## Decision

Option 3.

## Consequences

- No ID remapping.
- Time-ordered keys keep SQLite and Postgres B-tree inserts local.
- Hermes has no `crypto.getRandomValues`, so random bytes come from a fallback chain (ENGINEERING.md §10.2). IDs must be unique but need not be secret.

## Revisit when

—
