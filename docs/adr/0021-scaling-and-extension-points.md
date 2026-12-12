# 0021. Scaling limits and extension points

- **Status:** Accepted
- **Date:** 2026-12-11
- **Changes:** the storage contract in ENGINEERING.md §9.1, the seams in §11, and [spec/PROTOCOL.md](../../spec/PROTOCOL.md) §2, §6, §7.2, §8, §9 and §11.

## Context

Apps that adopt Syncline must be able to grow and to apply their own rules without forking it. A review and a benchmark (`npm run bench`) after Phase 1 found places where that was not true. Nothing is published yet, so contracts can still change for free. After v0.1.0 they cannot.

| Found | Effect |
|---|---|
| Each offline write scanned the whole outbox in `memoryStorage` | 8 ms per write with 4,000 pending, and growing |
| The storage contract read one row at a time | On a phone each call crosses into native code: thousands of calls for one page of a first sync |
| A pull scanned every record on the server, then filtered with `canRead` | Cost grew with everybody's data |
| A first sync stopped after 1,000 pages | More than a million records could never finish |
| A record a user lost access to stayed on their device | Stale and private data left behind |
| §11 promised a custom conflict resolver that did not exist | Merge rules were limited to five policies |
| Server hooks were synchronous and the store was fixed | `authorize` could not query a database |

## Options

1. Publish as is, and add these as users ask. Every contract change would then break adapters and backends.
2. Build every feature on the roadmap now (scopes, encryption, CRDTs).
3. Fix what limits growth, and turn each app-specific rule into a hook or interface. Leave features that can be added later without breaking anything.

## Decision

Option 3.

**Server**
- `ServerStore` is the database interface, with `memoryStore` and `sqliteStore` included. `sqliteStore` takes an open database, so it works with `node:sqlite` and drivers with the same shape, and needs no dependency.
- `partitions` says who can read what. A pull is then an index scan of the user's partitions. A record's partition never changes. A user's partitions may change: the cursor holds a fingerprint of them, and a mismatch means `RESET_REQUIRED`, which needs nothing new in the client or the protocol.
- `conflict` may be a function. It runs only for real conflicts and answers `apply`, `ignore`, `conflict` or the merged fields.
- `authorize`, `validate`, `canRead` and the resolver may be async. `onCommit` reports stored changes, and `write()` lets the backend change records itself.
- `createHttpHandler` and `createFetchHandler` cover Node frameworks and Fetch runtimes.

**Client**
- `StorageTx` gains `getRecords`, `getShadows` and paged `listRecords`. The engine reads a pulled page with two queries per collection.
- `batch()` stores many writes in one transaction, and `list()` reads a page. Collections may set `generateId` and `validate`.
- There is no limit on pages. A page that does not move the cursor is an error, so a faulty server cannot cause an endless loop.

## Consequences

- One push is one transaction. If a hook throws, nothing is applied, the answer is 500 and the client retries.
- Writes to one store run one at a time, because versions must become visible in order (spec §6.3). This limits write throughput per database, not the number of users reading. Hooks run inside that transaction, so slow hooks slow down all writes.
- Read cost grows with the number of partitions a user can read: one index lookup each per page.
- A change of access costs that user a new first sync.
- A client keeps the ids seen during a first sync in memory until it ends.

## Revisit when

- Write throughput of one store becomes a real limit. Then give each group of partitions its own version sequence.
- Users who change teams often make full resyncs expensive. Then sync partitions separately, with the `scopes` planned for Phase 6.
