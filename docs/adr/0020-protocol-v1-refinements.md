# 0020. Protocol v1 refinements from Phase 1

- **Status:** Accepted
- **Date:** 2026-12-11
- **Changes:** the protocol draft in ENGINEERING.md §7 (draft). The normative text is now [spec/PROTOCOL.md](../../spec/PROTOCOL.md).

## Context

Phase 1 turned the draft protocol into a spec, a reference server, a client engine and a deterministic simulator. Writing the code and running the simulator over thousands of seeds showed where the draft was wrong or vaguer than it should be. The protocol is not frozen until the first public release, so we fix it now.

## Options

1. Keep the draft and work around its problems in code.
2. Change the protocol where the draft was wrong, record each change here, and back each one with a conformance vector.

## Decision

Option 2. The changes:

| # | Draft | Now | Why |
|---|---|---|---|
| 1 | `seq` has no gaps; the server stops at a gap. | `seq` strictly increases, **gaps allowed**. | Clients compact pending ops before sending, which leaves gaps. Stopping at a gap would block such a client for ever. |
| 2 | The server keeps an idempotency table of `(clientId, opId) → result`. | The server keeps each client's **highest processed `seq`**. An op at or below it is a `duplicate`, answered with the record's current state. | One number per client instead of one row per op. Because `seq` only increases, it is just as exact. Cost: a retried op that was rejected or conflicted the first time comes back as `duplicate`, so the client gets the current state but not the original rejection. We accept that rare loss of an event; the data stays correct. |
| 3 | The server rejects an HLC too far ahead, and the client re-stamps and resends. | The server **re-stamps** the op itself with its own clock. | No extra round trip, and no way for a client with a broken clock to get stuck. Clients also merge the server's HLC from every response, so a clock that is behind catches up. |
| 4 | Responses carry `record`. | Responses carry `fields`, like ops. | One name for one thing. |
| 5 | A snapshot (pull from `null`) may skip tombstones; pruning makes any old cursor `RESET_REQUIRED`. | A snapshot may skip tombstones of records deleted **before it began**, and must deliver later deletes. It gets `RESET_REQUIRED` only if a tombstone newer than its start was pruned. | The simulator found both problems. Skipping every tombstone left records that were returned live on page 1 and deleted before a later page on the client for ever. Resetting snapshot cursors after pruning older tombstones restarted long snapshots endlessly. |
| 6 | Compaction is not specified. | Spec §4.2 defines it. A merged op keeps the earlier op's `opId` and `seq` and takes the later HLC. **An op that has been sent is never compacted.** | Keeping the earlier `seq` keeps an op ahead of later ops on other records that depend on it. The "never compact a sent op" rule matters: a sent op may already be applied even if no answer arrived. Breaking it on purpose made the simulator lose writes in 70% of seeds. |
| 7 | — | A rejected op counts as processed, and a new `merged` status covers ops the policy applied partly or not at all. | A retry of a rejected op must not be applied, and the client needs to know when the server's answer differs from what it sent. |

## Consequences

- `spec/PROTOCOL.md` is normative. ENGINEERING.md §7 now summarizes it.
- Each change has a vector in `spec/vectors/` (idempotency, clock, tombstones, compaction). Deliberately breaking the reference server makes the matching vector fail.
- Backends must store one `seq` per client for at least the retention window (spec §8). After that, a very old client's retried ops could be applied twice. This is harmless under `lww-field` (equal HLCs never overwrite) and is documented for the other policies.

## Revisit when

A backend implementer finds a rule here hard to implement on a common database. Then we change the spec before the first public release, or add a version-2 option after it.
