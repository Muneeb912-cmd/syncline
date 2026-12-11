# Syncline: Engineering Plan

> Offline-first data sync for React Native and the web. It works with any backend, has no runtime dependencies and connects directly to Redux Toolkit.

| | |
|---|---|
| **Status** | Phase 0 (foundations): workspace, CI and ADRs in place. No library code yet. |
| **Document owner** | Project maintainer |
| **Last updated** | 2026-12-11 |
| **Applies to** | `syncline` monorepo, all packages |
| **Process** | Follows [`.playbook/AGENTS.md`](../.playbook/AGENTS.md). Decisions are logged in §6 and later in `docs/adr/`. |

---

## Contents

1. [Problem and goals](#1-problem-and-goals)
2. [Research: the current landscape](#2-research-the-current-landscape)
3. [The gap we fill](#3-the-gap-we-fill)
4. [Core principles](#4-core-principles)
5. [Architecture](#5-architecture)
6. [Decision log: choices we had, and choices we made](#6-decision-log-choices-we-had-and-choices-we-made)
7. [Sync protocol specification (v1 draft)](#7-sync-protocol-specification-v1-draft)
8. [Redux Toolkit integration](#8-redux-toolkit-integration)
9. [Storage layer](#9-storage-layer)
10. [Legacy support](#10-legacy-support)
11. [Future-proofing](#11-future-proofing)
12. [Risks and countermeasures](#12-risks-and-countermeasures)
13. [Security and privacy](#13-security-and-privacy)
14. [Testing strategy](#14-testing-strategy)
15. [Development process](#15-development-process)
16. [Phases and milestones](#16-phases-and-milestones)
17. [Open questions](#17-open-questions)
18. [Glossary](#18-glossary)

---

## 1. Problem and goals

Mobile apps lose their network all the time: in lifts, on trains and in rural areas. A field-sales, inspection, logistics or note-taking app has to keep working, save every change and send it to the server once the network is back. It also has to do this without corrupting data or silently overwriting another user's edit.

Today a React Native team that uses **Redux Toolkit** has poor options:

- **RTK Query** caches reads but has no offline queue for mutations.
- **redux-offline** was the standard answer. It is now looking for maintainers and was designed before RTK, Hooks and the New Architecture.
- **Full sync databases** (WatermelonDB, RxDB, PowerSync and others) replace your state layer, need their own server or protocol, bring large dependency trees, or all three. Adopting one means rewriting how the app holds data.

### Goals

| # | Goal | Measured by |
|---|---|---|
| G1 | Writes work offline and are never lost once the call returns | Crash-injection tests: zero lost acknowledged writes |
| G2 | Every device converges to the same state as the server | Deterministic simulation: 10,000 random schedules converge |
| G3 | Conflicts are handled predictably and can be configured per collection | Conflict policies documented and covered by test vectors |
| G4 | Works with any backend | Protocol spec plus conformance test suite. The reference server has no dependencies. |
| G5 | Adds offline support to an existing Redux Toolkit app one slice at a time | Example app migrates one slice with fewer than 30 changed lines |
| G6 | **No runtime third-party dependencies** | `dependencies: {}` in every published package, checked in CI |
| G7 | Long-term support for older platforms and later versions | Support matrix (§10) tested in CI |
| G8 | Small and fast | Core under 12 KB min+gzip. Applying 1,000 changes on a mid-range Android phone takes under 100 ms (excluding storage I/O). |

### Non-goals (v1)

- Real-time collaborative text editing (character-level CRDTs). We leave an extension point for it (§11).
- Peer-to-peer sync with no server.
- A general query language. Filtering happens in JS or in the storage adapter.
- Syncing large binary files. We plan attachments for later (§16, Phase 7).
- Hosting a backend service. We publish a protocol and a reference server, not a cloud product.

---

## 2. Research: the current landscape

> Snapshot taken in December 2026. Several sources were written by vendors about their competitors, so claims below are marked where they could not be confirmed independently. Check each project's changelog again before quoting this in public.

| Project | Model | Backend | Fits with Redux? | Runtime deps | Notes |
|---|---|---|---|---|---|
| **WatermelonDB** | Lazy reactive DB on SQLite, own sync protocol | Any backend that implements its pull/push endpoints | No. It replaces your state layer. | Native SQLite plus JS deps | Conflict handling is simple. Reports of friction with the New Architecture since RN 0.76 (vendor-reported). |
| **RxDB** | Reactive document DB, many storages, replication plugins | Many backends through plugins | No. Uses RxJS observables. | RxJS and more. Some storage plugins are paid. | Mature and broad. Large API surface. |
| **PowerSync** | SQLite on the client, service streams changes from Postgres, Mongo or MySQL | Needs the PowerSync service (cloud or self-hosted) | No | Native SDK | Strong product. License limits building competing products (vendor-reported). |
| **ElectricSQL** | Read-path "shape" sync from Postgres over HTTP | Postgres plus the Electric service | No | Client libs | Reads only. You build the write path yourself. |
| **Replicache → Zero** (Rocicorp) | Replicache: client-side mutators, server rebase. Zero: query-driven sync for Postgres. | Replicache: any backend. Zero: Postgres. | No | Own runtime | Replicache is in maintenance mode. Zero is the active product (1.0 reported in mid-2026, not confirmed). **Replicache's rebase model is the main inspiration for our client design.** |
| **Legend-State** | Observable state plus sync plugins (Supabase, Keel, custom) | Plugins | Replaces Redux | Small | Fast, but asks you to switch state libraries. |
| **TinyBase, Triplit, Instant, Jazz** | Reactive stores and sync platforms | Varies, mostly their own | No | Varies | Good tools, but each is a platform choice. |
| **redux-offline** | Queues Redux "effect" actions and retries them | Any REST API | Yes | Few | Looking for maintainers. No conflict model, no local DB, no pull side. Predates RTK. |
| **RTK Query** | Request cache | Any | Yes (official) | Part of RTK | No offline mutation queue and no persistent cache. |
| **Automerge, Yjs, Loro** | CRDT documents | Any relay | Wrappers only | Large WASM or JS | Great for collaborative docs. Overkill for CRUD records, and the payloads grow over time. |

### What we learned from them

1. **Rebase, don't merge (Replicache).** Keep a confirmed server state and a queue of pending local operations. The UI shows the pending ops replayed on top of the confirmed state. When the server sends new data, replace the base and replay again. This gives correct optimistic UI and clean rollback.
2. **Pull and push separately, with a cursor (WatermelonDB, Electric).** A monotonic server cursor makes pull resumable and cheap. A single-timestamp cursor breaks with clock skew, so the cursor must come from the server's own sequence.
3. **Tombstones need a retention policy (all of them).** A device that is offline longer than tombstones are kept needs a full resync path, not undefined behaviour.
4. **The protocol is the product (PowerSync, Electric).** Backend independence only holds if the protocol is written down and testable. Libraries that "work with any backend" but have no conformance suite end up working with one backend.
5. **Dependencies age badly in React Native.** Every abandoned library on the roadmap died partly through native build drift. Keeping the JS core dependency-free and the native surface tiny protects the project's lifetime.

Sources: [RxDB alternatives](https://rxdb.info/alternatives.html), [PowerSync: React Native local database options](https://powersync.com/blog/react-native-local-database-options), [Replicache](https://replicache.dev/), [InfoQ: Zero version 1](https://infoq.com/news/2026/06/zero-version-1), [Expo local-first guide](https://docs.expo.dev/guides/local-first/), [Smashing: architecture of local-first web development](https://smashingmagazine.com/2026/05/architecture-local-first-web-development/), [RTK Query overview](https://redux-toolkit.js.org/rtk-query/overview), [redux-offline README](https://cdn.jsdelivr.net/gh/redux-offline/redux-offline@develop/README.md), [Building sync on SQLite without PowerSync](https://dev.to/superoskin/i-didnt-need-powersync-so-i-built-sync-on-top-of-sqlite-in-react-native-p95).

---

## 3. The gap we fill

> **Syncline is the offline layer for apps that already use Redux Toolkit.** It keeps your store, your backend and your build setup. It adds a durable outbox, a pull/push protocol you can implement on any server, and conflict handling, with zero runtime dependencies.

What no existing option combines:

- **Redux-native.** Synced data appears in the store as normalized `{ ids, entities }` state, the same shape as `createEntityAdapter`. Your existing selectors, `useSelector`, DevTools and listener middleware keep working.
- **Backend-agnostic, with a spec and a conformance suite.** Implement two HTTP endpoints in any language and prove your server is correct by running our test vectors.
- **Zero runtime dependencies.** Every published package has an empty `dependencies` field.
- **Gradual adoption.** Sync one collection first. No big-bang migration.

---

## 4. Core principles

1. **Zero runtime dependencies.** We use only the language, the platform (Web APIs, React Native core, iOS and Android SDKs, Node built-ins) and the user's own peer libraries (Redux and React). These are always optional peers, imported only as types where possible.
2. **The server is the authority.** Clients propose operations, and the server decides. The client never assumes its write won.
3. **Durable before acknowledged.** A mutation's promise resolves only after the data and its outbox entry are committed in one storage transaction.
4. **Interfaces at every boundary.** Storage, transport, clock, ID generation, conflict resolution, scheduling and logging are all injected. This is how we survive platform changes (§11).
5. **Deterministic core.** Given the same inputs, the engine produces the same outputs. No hidden timers or randomness, so it can be simulation-tested.
6. **Small, boring code.** Plain functions and plain objects, no classes with deep inheritance, no clever metaprogramming. Playbook rule 10 applies.
7. **Spec first.** The protocol and storage schema are versioned documents with test vectors. Code implements the spec, not the other way round.

---

## 5. Architecture

### 5.1 Packages (one monorepo, npm workspaces)

| Package | Purpose | Runtime deps | Peer deps (optional) |
|---|---|---|---|
| `@syncline/core` | Engine, outbox, rebase, HLC clock, protocol client, memory storage, `fetch` transport | none | none |
| `@syncline/redux` | Reducer, middleware, action creators, selectors, matchers for Redux Toolkit | none | `@reduxjs/toolkit` ≥1.9 **or** `redux` ≥4 (types only) |
| `@syncline/react` | `useQuery`, `useRecord`, `useSyncStatus` for apps without Redux | none | `react` ≥18 |
| `@syncline/storage-indexeddb` | Web storage on IndexedDB, plus multi-tab coordination | none | none |
| `@syncline/storage-sqlite` | React Native Turbo Module using the **operating system's own SQLite** (iOS `libsqlite3`, Android `android.database.sqlite`) | none | `react-native` (New Architecture) |
| `@syncline/server` | Reference server and conformance suite on `node:http` and `node:sqlite` | none | none |

Docs will include **"bring your own storage" recipes** for `op-sqlite`, `expo-sqlite` and MMKV. These are adapters users copy into their app. We never depend on those libraries.

### 5.2 Runtime view

```mermaid
flowchart TB
  subgraph App["Your app"]
    direction LR
    UI[Components] -- "dispatch put / patch / remove" --> MW[Syncline middleware]
    MW -- "syncline/changed" --> RS[(Redux store<br/>syncline slice)]
    RS -- useSelector --> UI
  end
  subgraph Core["@syncline/core"]
    direction LR
    ENG[Engine] --> OB[(Outbox)]
    ENG --> RB[Rebase +<br/>conflict policies]
    ENG --> CL[HLC clock]
    ENG --> SCH[Scheduler<br/>backoff + jitter]
  end
  MW -- mutations --> ENG
  ENG -- events --> MW
  ENG <--> ST[(Storage adapter<br/>OS SQLite · IndexedDB · memory)]
  SCH --> TR[Transport<br/>fetch · custom]
  TR <-- "pull / push · JSON over HTTP" --> SV[(Any backend<br/>implementing the spec)]
```

### 5.3 Data model on the device

For each collection:

- **`records`** is the *view*: what the UI reads, which is the server state with pending ops applied.
- **`shadows`** holds the last confirmed server copy, **only for records that have pending ops**. Most records have no shadow, which keeps storage small.
- **`outbox`** is an append-only list of pending operations, ordered by local sequence.
- **`meta`** holds the pull cursor, client ID, schema version, protocol version and clock state.
- **`conflicts`** holds conflicts waiting for the user, under the `manual` policy.

Write path: `mutate(op)` runs in one transaction. It writes the shadow if this is the first pending op for the record, applies the op to the view, appends to the outbox and commits. It then emits a `changed` event.

Pull path: for each server change in a page, in one transaction, the record either has no pending ops (write it to the view) or has pending ops (write it to the shadow, then set view = replay(outbox ops for the record, shadow)). The cursor is saved in the same transaction.

Push ack: remove the acknowledged ops. If a record has no pending ops left, the server's returned version becomes the view and the shadow is deleted. If the server rejects an op, remove it and recompute the view from the shadow and the remaining ops. This is a rollback, and the app is told why.

---

## 6. Decision log: choices we had, and choices we made

Each row has a full record in [`docs/adr/`](adr/README.md): D*n* is ADR *n*. A changed decision gets a new ADR that supersedes the old one. "Revisit when" says what would make us change our mind.

| # | Decision | Options considered | **Chosen** | Why | Revisit when |
|---|---|---|---|---|---|
| D1 | Runtime dependencies | (a) Use RxJS, uuid, NetInfo and similar. (b) Zero runtime deps. | **(b)** | Your preference, plus it is a lasting advantage: no transitive breakage, no supply-chain exposure, tiny bundle, no version conflicts with the host app. The cost is writing about 300 lines of our own (HLC, UUIDv7, backoff, event emitter). | Never for the core. Dev dependencies are allowed (D15). |
| D2 | Where synced data lives | (a) Redux is the source of truth and storage just persists it (redux-persist style). (b) The engine owns durable state and Redux holds a *projection*. | **(b)** | Redux state is in memory and lost on a crash. Durability and the outbox need transactions. Keeping Redux as a projection lets us choose which collections to mirror, so a 100k-row table can stay out of memory. | — |
| D3 | Change tracking | (a) Dirty flags per record (WatermelonDB). (b) Snapshot diffing. (c) **Operation log (outbox).** | **(c)** | Ops keep the user's intent (which fields changed), make push idempotent through op IDs, support rebase and rollback, and can be compacted. Dirty flags lose intent, and diffing is slow and ambiguous. | — |
| D4 | Client consistency model | (a) Last write overwrites. (b) Merge in place. (c) **Rebase: confirmed base plus pending ops replayed.** | **(c)** | Correct optimistic UI. Server corrections and rejections roll back cleanly. Proven by Replicache. | — |
| D5 | Conflict strategy | (a) Server order (last arrival wins). (b) Client wins. (c) **Field-level last-writer-wins by HLC, server-evaluated (default)**, with per-collection overrides. (d) CRDT everywhere. | **(c)**, with policies `lww-field` (default), `server-wins`, `client-wins`, `server-order` and `manual` | Field-level LWW means two users editing different fields of the same record both win. An HLC means a week-old offline edit does not overwrite this morning's edit just because it arrived later, which is the main flaw of (a). CRDTs cost payload size and server complexity that CRUD apps don't need, so we keep them as an extension (§11). | A user needs text merging. We would add a CRDT field type, not change the default. |
| D6 | Ordering and clocks | (a) Device wall clock. (b) Server timestamps only. (c) Vector clocks. (d) **Hybrid Logical Clock (HLC)**, combined with the server sequence for cursors. | **(d)** | An HLC stays close to wall time, never goes backwards, and orders events between devices even when clocks are skewed. Vector clocks grow with the number of devices. The pull cursor is always the server's own sequence and never a timestamp. | — |
| D7 | Record IDs | (a) Server-assigned (needs a round trip, and offline creates need ID remapping). (b) UUIDv4. (c) **UUIDv7, generated on the client.** | **(c)** | You can create records offline and reference them right away. UUIDv7 is time-ordered, so SQLite and Postgres B-tree inserts stay local. It is an RFC 9562 standard that every backend can store. | — |
| D8 | Deletes | (a) Hard delete. (b) **Tombstones with a retention window, plus a reset protocol.** | **(b)** | Without tombstones, offline devices never learn about deletes. Retention is bounded, and devices older than the window get `RESET_REQUIRED` and resync fully (§7.6). Concurrent delete and update: **delete wins**, unless the collection sets `resurrectOnUpdate`. | — |
| D9 | Wire format | (a) Protobuf or MessagePack. (b) **JSON over HTTP.** | **(b)** | Works in every language, readable when debugging, needs no codec dependency, and gzip on the server closes most of the size gap. The transport interface allows a binary codec later. | Payload size is measured as a real problem. |
| D10 | Transport | (a) WebSocket only. (b) **Request/response pull and push, with an optional "poke" channel.** | **(b)** | Works through every proxy and CDN, has no connection state, and fits serverless backends. Real-time updates come from an optional poke (WebSocket, SSE or push notification) that only triggers a pull. Correctness never depends on it. | — |
| D11 | Native storage on React Native | (a) Depend on op-sqlite. (b) Depend on expo-sqlite. (c) **Our own small Turbo Module over the OS's built-in SQLite**, plus BYO adapters for (a) and (b). | **(c)** | Meets the no-third-party rule. The OS SQLite is maintained by Apple and Google. We need about 6 native methods (open, exec, query, transaction, close, random bytes), so the module stays small. Users already on op-sqlite or expo-sqlite can plug those in through the adapter interface. | Profiling shows the OS SQLite is too slow for target workloads. Then document op-sqlite as the recommended BYO adapter. |
| D12 | Native module architecture | (a) Support the Old Architecture bridge too. (b) **New Architecture (Turbo Module) only.** | **(b)** | The New Architecture became the default in RN 0.76, and RN 0.82 dropped the legacy architecture. Supporting both doubles native testing for a shrinking audience. Old-architecture apps can still use the JS core with a BYO adapter (§10). | — |
| D13 | Package layout | (a) One package with subpath exports. (b) **Monorepo of small packages.** | **(b)** | Native code must not ship to web-only users. Redux and React users each install only what they use. Each package can be versioned independently if needed (we start with all packages on the same version). | — |
| D14 | Monorepo tooling | (a) Turborepo, Nx or Lerna. (b) **npm workspaces plus plain Node scripts.** | **(b)** | Built into npm, nothing to keep updated. | The build takes more than 2 minutes. |
| D15 | Dev tooling | (a) Jest, ESLint, Prettier, tsup, Changesets. (b) **TypeScript only, `node:test`, `tsc` builds, our own scripts for release, size and API checks.** | **(b)** | Runtime purity is the hard rule. Keeping dev deps tiny also means CI never breaks on a tool upgrade. `node:test` and `node:assert` cover what we need. The example app is the exception: it uses Expo or the RN CLI as an app, not as a library dependency. | A dev tool would save more time than it costs to maintain. |
| D16 | Language and output | **TypeScript source, compiled to ES2019 JS, dual ESM and CJS, plus `.d.ts`.** | — | ES2019 runs on Hermes, older JavaScriptCore and every evergreen browser without polyfills (§10). Dual output works with Metro, webpack, Vite and Node. | — |
| D17 | Redux integration | (a) Store enhancer. (b) Wrap `configureStore`. (c) **Middleware plus reducer plus plain action creators, no runtime import of Redux.** | **(c)** | Middleware is the most stable Redux extension point, unchanged since 2015. With no runtime import, one build works with Redux 4 and 5 and RTK 1.9 and 2.x. | — |
| D18 | Network detection | (a) Depend on NetInfo. (b) **Treat transport failures as offline, plus an optional `setOnline()` signal the app can feed.** | **(b)** | No dependency. A failed request is the real proof of being offline, because a "connected" Wi-Fi with no internet fools every reachability API. | — |
| D19 | License | MIT, Apache-2.0 | **MIT** | Same as the playbook and most of the RN ecosystem. Simplest for adopters. | A contributor or company needs an explicit patent grant. Then Apache-2.0. |

---

## 7. Sync protocol specification (v1 draft)

This section becomes `spec/PROTOCOL.md` in Phase 1, with JSON test vectors in `spec/vectors/`.

### 7.1 Concepts

- **Client:** one installation, with a stable `clientId` (UUIDv7) created on first run.
- **Collection:** a named set of records, such as `todos`.
- **Record:** a JSON object with `id` (UUIDv7 string) and user fields. Reserved keys start with `$`.
- **Operation (op):** `put` (create or replace), `patch` (set some fields) or `delete`.
- **Version:** the server change sequence number of the last write to a record. It is a monotonic integer, encoded as a string to stay safe past 2^53.
- **Cursor:** opaque string from the server. Clients store it and send it back unchanged.

### 7.2 Operation

```json
{
  "opId": "0193b7e4-...",
  "clientId": "0193b7a0-...",
  "seq": 42,
  "collection": "todos",
  "recordId": "0193b7e4-...",
  "kind": "patch",
  "fields": { "title": "Buy milk", "done": false },
  "baseVersion": "1871",
  "hlc": "0001733900000000:0003:0193b7a0"
}
```

`seq` increases by 1 per client and lets the server detect gaps. The `hlc` is encoded so that plain string comparison gives the correct order.

### 7.3 Push

`POST {base}/push`

```json
{ "protocol": 1, "schemaVersion": 3, "clientId": "...", "ops": [ /* ≤ 500 ops, ascending seq */ ] }
```

Response:

```json
{
  "results": [
    { "opId": "...", "status": "applied",  "version": "1902", "record": { } },
    { "opId": "...", "status": "merged",   "version": "1903", "record": { } },
    { "opId": "...", "status": "conflict", "server": { }, "version": "1900" },
    { "opId": "...", "status": "rejected", "code": "VALIDATION", "message": "title too long" }
  ]
}
```

Rules:

- **Idempotent.** The server stores processed `(clientId, opId)` pairs. A repeated op returns its original result.
- **Ordered.** The server processes one client's ops in `seq` order. If there is a gap (missing seq), it stops at the gap and returns results only up to it.
- **Authorized per op.** The server checks that the authenticated user may write this record. Being in the client's outbox grants nothing.
- `rejected` is permanent. The client rolls back the op and emits `syncline/rejected`. Temporary failures use HTTP 5xx or 429 so the client retries.

### 7.4 Pull

`POST {base}/pull`

```json
{ "protocol": 1, "schemaVersion": 3, "clientId": "...", "cursor": "c_18a0", "limit": 1000 }
```

```json
{
  "changes": [
    { "collection": "todos", "id": "...", "version": "1904", "record": { }, "deleted": false }
  ],
  "cursor": "c_18b2",
  "hasMore": true
}
```

- The server returns only records the user may read. Scoping is the server's job.
- Changes are in server sequence order. The client applies each page in one transaction and saves the new cursor in the same transaction, so a crash mid-pull resumes cleanly.
- `cursor: null` means first sync: the server sends a snapshot of all visible records, then continues from its current sequence.

### 7.5 Sync cycle

1. **Push first**, until the outbox is empty or a non-retryable error occurs.
2. **Pull** until `hasMore` is false.
3. Rebase any records whose shadows changed.

The scheduler triggers a cycle on app start, on foreground, after a local mutation (debounced, default 1 s), on a poke, on `setOnline(true)` and on a periodic timer. On failure it retries with exponential backoff and full jitter: base 1 s, capped at 5 min.

### 7.6 Errors and control responses

| Response | Meaning | Client behaviour |
|---|---|---|
| `401` / `403` | Auth expired or missing | Pause sync, emit `syncline/authRequired`, resume on `setAuth()` |
| `409 RESET_REQUIRED` | Cursor is older than tombstone retention | Keep the outbox, clear the view and shadows, pull from `cursor: null`, rebase the outbox |
| `426 UPGRADE_REQUIRED` | Client protocol or schema too old | Stop syncing, keep writing locally, emit `syncline/upgradeRequired` so the app can prompt for an update |
| `429` / `5xx` / network error | Temporary | Back off and retry. Honour `Retry-After`. |

### 7.7 What a backend must store

- A **change log** or per-row `version` from one monotonic sequence (for example a Postgres `bigserial` or sequence).
- **Tombstones** (`deleted_at`, `version`), kept for at least the retention window (default 30 days, configurable).
- **Field HLCs** per record, for `lww-field`: a small JSON object `{ field: hlc }`.
- An **idempotency table**: `(client_id, op_id) → result`, kept for at least the retention window.
- Each client's **last processed seq**.

The reference server (`@syncline/server`) implements all of this in about 500 lines on `node:sqlite`. Its tests double as the **conformance suite** that any backend can run against itself.

---

## 8. Redux Toolkit integration

### 8.1 Setup

```ts
import { configureStore } from '@reduxjs/toolkit';
import { createSyncEngine, fetchTransport } from '@syncline/core';
import { createSyncRedux } from '@syncline/redux';
import { sqliteStorage } from '@syncline/storage-sqlite';

const engine = createSyncEngine({
  storage: sqliteStorage({ name: 'app.db' }),
  transport: fetchTransport({ url: 'https://api.example.com/sync', getHeaders: getAuthHeaders }),
  collections: {
    todos:    { conflict: 'lww-field' },
    comments: { conflict: 'server-wins', mirror: false }, // large: not mirrored into Redux
  },
  schemaVersion: 1,
});

const sync = createSyncRedux(engine);

export const store = configureStore({
  reducer: { syncline: sync.reducer, ui: uiReducer },
  middleware: (getDefault) => getDefault().concat(sync.middleware),
});

sync.start(store); // hydrates mirrored collections from storage, starts the scheduler
```

### 8.2 Writing data

```ts
const todo = await dispatch(sync.actions.put('todos', { title: 'Buy milk', done: false }));
dispatch(sync.actions.patch('todos', todo.id, { done: true }));
dispatch(sync.actions.remove('todos', todo.id));
```

- The middleware intercepts `syncline/mutate`. It returns a promise that resolves once the write is durable (principle 3, §4) and rejects if storage fails.
- The store updates **at once** through an optimistic `syncline/changed` action, which is reverted if the durable write fails. Set `durability: 'await'` to update the store only after commit.

### 8.3 Reading data

```ts
const todos = useSelector(sync.selectors('todos').selectAll);
const todo  = useSelector((s) => sync.selectors('todos').selectById(s, id));
const status = useSelector(sync.selectStatus); // { online, syncing, pending, lastSyncedAt, error }
```

The state shape is the same as `createEntityAdapter`, so teams can use their existing patterns.

### 8.4 Bring your own slice (gradual adoption)

An existing slice can stay in charge of its own state and react to sync changes:

```ts
import { isSyncChange } from '@syncline/redux';

const todosSlice = createSlice({
  name: 'todos',
  initialState: todosAdapter.getInitialState({ filter: 'all' }),
  reducers: { setFilter(state, a) { state.filter = a.payload; } },
  extraReducers: (b) => b.addMatcher(isSyncChange('todos'), (state, { payload }) => {
    todosAdapter.upsertMany(state, payload.upserted);
    todosAdapter.removeMany(state, payload.removed);
  }),
});
```

### 8.5 Redux rules we follow

- **Every action is serializable.** HLCs and versions are strings, dates are ISO strings, and there are no class instances. This passes RTK's serializability check.
- **Plain object actions with `type`, `payload` and `meta`.** They follow the Flux Standard Action shape and show up clearly in Redux DevTools.
- **Batched dispatches.** A pull page of 1,000 changes is one `syncline/changed` action, not 1,000, so the UI renders once.
- **No runtime import from `redux` or `@reduxjs/toolkit`.** Types come from `import type`, so we never pin the host app's Redux version.
- **Listener middleware works.** Apps can react with `startListening({ matcher: isSyncRejected, effect: showToast })`.

### 8.6 RTK Query (Phase 6)

A `syncedBaseQuery` that reads from the local store when offline, and an `onQueryStarted` helper that turns RTK Query mutations into outbox ops. This lets RTK Query users add offline writes without changing their endpoint definitions.

---

## 9. Storage layer

### 9.1 Adapter interface (summary)

```ts
interface StorageAdapter {
  readonly capabilities: { transactions: true; maxBatch?: number };
  open(schema: LocalSchema): Promise<void>;
  transaction<T>(fn: (tx: StorageTx) => Promise<T>): Promise<T>; // all-or-nothing
  close(): Promise<void>;
}
interface StorageTx {
  getRecords(col: string, ids: string[]): Promise<Row[]>;
  scanRecords(col: string, opts?: { after?: string; limit?: number }): Promise<Row[]>;
  putRecords(col: string, rows: Row[]): Promise<void>;
  deleteRecords(col: string, ids: string[]): Promise<void>;
  getShadows / putShadows / deleteShadows   // same shape
  appendOps(ops: Op[]): Promise<void>;
  readOps(opts: { limit: number }): Promise<Op[]>;
  removeOps(opIds: string[]): Promise<void>;
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
}
```

The conformance suite `@syncline/core/storage-tests` runs against every adapter, including users' own.

### 9.2 Adapters

| Adapter | Platform | Built on | Notes |
|---|---|---|---|
| `memoryStorage` | Any | JS Maps | Tests, SSR, prototyping |
| `@syncline/storage-indexeddb` | Web, Electron | IndexedDB | Handles `QuotaExceededError`. One leader tab syncs, chosen with Web Locks, and others are notified through `BroadcastChannel`. Both APIs are feature-detected with a fallback. |
| `@syncline/storage-sqlite` | iOS, Android | OS SQLite through a Turbo Module | WAL mode. Rows are stored as JSON text. Indexes only on `id`, `version` and outbox `seq`. |
| BYO recipes | RN | op-sqlite, expo-sqlite, MMKV | Copy-paste adapters in docs, tested in CI as examples |

### 9.3 SQLite compatibility rules (legacy Android)

Android ships the SQLite version of each OS release, and RN's minimum Android (API 24, Android 7) ships **SQLite 3.9**. So the SQL we write must avoid:

- `INSERT ... ON CONFLICT DO UPDATE` (UPSERT, 3.24+). We use `INSERT OR REPLACE` inside a transaction, or `UPDATE` then `INSERT`.
- `RETURNING` (3.35+), window functions (3.25+) and `ALTER TABLE RENAME COLUMN` (3.25+).
- JSON1 SQL functions. Their availability varies, so JSON is parsed in JS.

CI runs the native adapter's test suite on the oldest supported Android emulator.

---

## 10. Legacy support

### 10.1 Support matrix (target for v1.0)

| Platform | Minimum | Why |
|---|---|---|
| JS engine | ES2019 syntax: Hermes, JavaScriptCore (iOS 15+), Chrome 80+, Safari 14+, Firefox 78+, Node 18+ | No transpile-time polyfills needed |
| React Native (JS core, `@syncline/redux`, `@syncline/react`) | 0.70+ with any storage adapter | Pure JS. Works on old and new architecture. |
| React Native (`@syncline/storage-sqlite`) | 0.76+ New Architecture | D12 |
| iOS / Android (native adapter) | Same as RN's own minimums (iOS 15.1, Android API 24) | Follow RN, never stricter |
| Redux | `redux` 4.x / 5.x, `@reduxjs/toolkit` 1.9 / 2.x | No runtime import (D17) |
| React | 18+ for `@syncline/react` (uses `useSyncExternalStore`) | Older React can use the Redux binding |
| Node (server and tooling) | 18+ for core. The reference server needs a Node version with a stable `node:sqlite` (see §17). | — |

### 10.2 Rules that keep old runtimes working

- **No newer built-ins without feature detection:** `structuredClone`, `crypto.randomUUID`, `AbortSignal.timeout`, `Array.prototype.at`, `Object.hasOwn`, `Array.prototype.findLast`, `BroadcastChannel` and `navigator.locks`. Each has a small internal fallback or is optional.
- **Random bytes:** Hermes has no `crypto.getRandomValues`. Order of use: `globalThis.crypto.getRandomValues`, then the native module's `randomBytes`, then a user-supplied `random` option, then a time-and-counter fallback with a dev-mode warning. IDs need to be unique, not secret, so the fallback is safe.
- **`fetch`** is the only network API we call, and it can be injected for environments without it.
- **No top-level `await`, no decorators, no `class` private `#fields`** in output. All three still trip some bundler and engine combinations.

### 10.3 Data and protocol compatibility

- **Local schema migrations** are forward-only, numbered functions run inside a transaction at `open()`. A failed migration leaves the old data untouched.
- **Protocol version** is sent with every request. The server supports versions *N* and *N-1* for at least 12 months after *N* ships.
- **Unknown fields are kept.** Clients store and forward record fields they don't recognise, so an older app version never erases data written by a newer one.

### 10.4 Versioning and deprecation policy

- Strict SemVer. Anything exported from a package entry point is public API, checked by an API report diff in CI.
- Deprecations are announced in a minor release with a runtime dev-only warning, and removed in the next major, **no sooner than 6 months later**.
- After 1.0, the previous major gets security and data-loss fixes for **12 months** on a `v{N}` maintenance branch.
- Dropping a platform minimum (for example RN 0.70 to 0.74) is a major release.

---

## 11. Future-proofing

| Area | Built-in seam | What it allows later |
|---|---|---|
| Storage | `StorageAdapter` interface plus conformance suite | New engines (OPFS SQLite on web, new RN storage) without touching the core |
| Transport | `Transport` interface (`pull`, `push`, optional `subscribe`) | WebSocket or SSE pokes, GraphQL, gRPC-web, binary codecs |
| Conflicts | Per-collection `conflict` policy plus custom resolver hook | CRDT field types (text, counters, sets) as opt-in plugins |
| Scope | Protocol reserves `scopes` on pull | Partial sync ("only this project's records"), similar to PowerSync buckets or Electric shapes |
| Encryption | Storage wrapper `encrypted(adapter, keyProvider)` | Encryption at rest. End-to-end encryption, where the server stores ciphertext and conflict handling falls back to whole-record LWW. |
| Attachments | Reserved `$blob` field type plus a separate upload queue | Offline photos and files without bloating the JSON outbox |
| Background | Scheduler is injected | iOS BGTaskScheduler and Android WorkManager runners in a separate optional package |
| Observability | `logger` and `onEvent` hooks, silent by default | Metrics, tracing and debugging panels in DevTools |
| Spec | Versioned protocol document plus language-neutral JSON test vectors | Server SDKs in Go, Python, Kotlin and others, built and verified by the community |

Rules that protect future work:

- **Reserve names now:** `$`-prefixed record keys, `syncline/*` action types and `x-syncline-*` headers.
- **Additive protocol changes only** within a protocol version. Unknown response fields are ignored and unknown request fields are rejected by the server only in strict mode.
- **No reliance on React Native internals.** The native module uses only the public Turbo Module and codegen APIs.

---

## 12. Risks and countermeasures

| # | Risk | Impact | Likelihood | Countermeasure |
|---|---|---|---|---|
| R1 | App killed during a write | Lost or half-written data | High on mobile | One transaction for data, shadow and outbox. The promise resolves only after commit. Crash-injection tests (§14). |
| R2 | App killed during pull | Cursor ahead of applied data, or the reverse | High | Page and cursor committed in the same transaction. Pages are idempotent to re-apply. |
| R3 | Same op pushed twice (timeout, then retry) | Duplicate records or double increments | High | Server idempotency on `(clientId, opId)`. Ops describe final values, not increments. Counters use a future CRDT field. |
| R4 | Device clock wrong by hours or days | Wrong conflict winner | Medium | HLC. The server rejects HLCs more than a configured window ahead of its own clock (default 1 h) and the client re-stamps. Pull cursors never use time. |
| R5 | Device offline longer than tombstone retention | Deleted records come back | Low to medium | `RESET_REQUIRED`, full resync and outbox rebase (§7.6). |
| R6 | Outbox grows without limit (weeks offline) | Slow startup, slow push | Medium | Compaction: consecutive patches to the same record merge, and put plus delete before push cancel out. Batch push at 500 ops. Warn at 10k pending. |
| R7 | Poison op (server always rejects it) | Queue blocked forever | Medium | `rejected` is permanent: roll back, keep a dead-letter record, emit an event, continue. Temporary errors retry. |
| R8 | Op depends on a rejected op (child of a rejected parent) | Orphaned data | Low to medium | The server rejects with `DEPENDENCY`. The client rolls back. Docs recommend validating foreign keys on the server. |
| R9 | Two tabs or two engine instances sync at once | Double pushes, cursor races | Medium (web) | Single leader per storage through Web Locks. In RN, one engine per database is enforced with a lock row. Idempotency covers the rest. |
| R10 | Huge first sync | Slow first launch, memory spikes | Medium | Pagination, progress events, collections with `mirror: false`, optional `scopes`. |
| R11 | Redux store bloated by large collections | Memory and slow selectors | Medium | `mirror: false` plus `engine.query()` or hooks that read from storage on demand. |
| R12 | Auth expires mid-sync | Repeated 401 loops | High | Pause on 401 or 403, emit an event, resume on `setAuth()`. No retry storm. |
| R13 | New app version changes the schema while old versions are still in use | Data loss or crashes | High over time | Unknown fields kept (§10.3). Server accepts N-1. `UPGRADE_REQUIRED` stops sync but keeps local writes. |
| R14 | OS SQLite differences across Android versions | Crashes on old devices | Medium | SQL subset (§9.3), tests on the oldest emulator. |
| R15 | Web storage quota or eviction | Data loss on web | Medium | Call `navigator.storage.persist()` when available, handle `QuotaExceededError`, document the limits. |
| R16 | Supply chain (compromised dependency or publish account) | Malicious release | Low, severe | Zero runtime deps. Publish from CI with npm provenance, 2FA, a lockfile and a minimal set of dev deps. |
| R17 | Scope creep into a full database | Project never ships | High | Non-goals (§1). Each phase has an exit test. Features need a real user request before they enter the plan. |
| R18 | Maintainer burnout (single maintainer) | Project stalls, like redux-offline | Medium | Small surface, spec plus conformance tests so others can contribute safely, `CONTRIBUTING.md`, good-first-issue labels, no exotic tooling. |

---

## 13. Security and privacy

- **The client is untrusted.** The server authenticates every request and authorizes every op against the record and the user. The reference server shows this pattern clearly, and the conformance suite includes "wrong user" cases.
- **Tenant boundaries** are enforced on pull (scoping) and push (ownership checks). This is the server's job. The spec says so in bold.
- **Local data is not encrypted by default.** We document that clearly, and provide the `encrypted()` storage wrapper hook. Apps that handle sensitive data must turn it on and keep keys in the platform keystore.
- **No secrets in storage meta.** Auth headers come from `getHeaders()` at request time and are never persisted by Syncline.
- **Logging is silent by default.** The logger interface never receives record payloads unless `debugPayloads: true` is set.
- **Logout:** `engine.wipe()` deletes all local data, outbox and meta in one call. Docs warn that this drops unsynced changes and show how to check `pending` first.

---

## 14. Testing strategy

All tests run with **`node:test`** and **`node:assert`**, so no test framework is needed.

| Layer | What | How |
|---|---|---|
| Unit | HLC, UUIDv7, backoff, compaction, conflict policies, reducers | Pure function tests |
| Protocol vectors | Request/response pairs in `spec/vectors/*.json` | Run against both the client and the reference server |
| Storage conformance | Every adapter | Shared suite. Memory and IndexedDB in Node (IndexedDB through a minimal in-repo fake), SQLite on simulators and emulators. |
| **Deterministic simulation** | N clients, 1 server, a simulated network with drops, duplicates, delays and reorders, simulated crashes and clock skew | Seeded PRNG drives the whole schedule. Checks that all clients converge to the server state, no acknowledged write is lost, and the outbox is empty at quiescence. 10,000 seeds in CI nightly, 500 per PR. A failing seed reproduces exactly. |
| Crash injection | Storage adapter wrapper that throws at a random point inside a transaction | Checks that the database is either fully before or fully after |
| Redux integration | Real `configureStore` (dev dep) with RTK 1.9 and 2.x, Redux 4 and 5 | Matrix job |
| Example app E2E | Expo and RN CLI example apps on iOS and Android | Manual checklist per release at first, automated with Maestro or Detox later (dev-only) |
| Performance | Apply 1k / 10k changes, push 500 ops, startup with 10k pending | Benchmark script with tracked numbers. A regression over 20% fails the nightly job. |
| Size | Gzip size of each package entry | Our own script. Over budget fails CI. |

---

## 15. Development process

Process follows the AI engineering playbook in `.playbook/` (submodule). Project-specific rules are in the root `AGENTS.md`.

### 15.1 Workflow

`Intake → Recon → Plan → Implement → Verify → Review → Integrate → Report`, sized by playbook tiers:

- **XS/S:** docs, small fixes.
- **M:** new adapter, new API.
- **L / Risky:** anything touching the protocol, storage schema, conflict semantics or release. These need an ADR and explicit maintainer approval before merge.

### 15.2 Repository layout (target)

```
syncline/
├── .playbook/               # AI engineering playbook (git submodule)
├── AGENTS.md / CLAUDE.md    # project rules for humans and AI agents
├── docs/
│   ├── ENGINEERING.md       # this document
│   └── adr/                 # one file per decision (from §6)
├── spec/
│   ├── PROTOCOL.md          # normative protocol spec
│   └── vectors/             # JSON test vectors
├── packages/
│   ├── core/  redux/  react/
│   ├── storage-indexeddb/  storage-sqlite/
│   └── server/
├── examples/
│   ├── expo-todo/           # RN + RTK, offline todo list
│   └── web-todo/
└── scripts/                 # size check, API report, release, dependency guard
```

### 15.3 Git and releases

- Trunk-based: short-lived branches `feat/…`, `fix/…`, `docs/…` merged to `main` by PR. Squash merge with a Conventional Commit title.
- `main` is protected: CI must pass and the PR must be reviewed (self-review checklist while solo).
- Releases: `scripts/release.mjs` bumps versions, generates `CHANGELOG.md` from Conventional Commits and tags. A GitHub Actions workflow publishes to npm with `--provenance` on tag push. Pre-releases use the `next` dist-tag.
- Until 1.0, minor versions may break the API, with migration notes in the changelog. The **protocol** is frozen at v1 from the first public release.

### 15.4 CI (GitHub Actions)

| Job | Trigger | Checks |
|---|---|---|
| `verify` | Every PR | `tsc --noEmit` (strict), `node --test`, size budget, API report diff, **dependency guard** (fails if any package has a non-empty `dependencies`) |
| `compat` | Every PR | Node 18 / 20 / 22 / 24 matrix, Redux and RTK version matrix |
| `simulate` | Nightly | 10,000-seed simulation plus benchmarks |
| `native` | PRs touching `storage-sqlite`, plus nightly | iOS simulator and Android emulator (oldest and newest supported API) |
| `release` | Tag `v*` | Build, test, publish with provenance |

### 15.5 Definition of done (per PR)

Matches playbook rule 08, plus:

- Tests for the change, including a simulation scenario if sync behaviour changed.
- Docs and types updated, with a changelog entry if the change is user-visible.
- No new runtime dependency (CI enforces this).
- Size budget and API report reviewed.

---

## 16. Phases and milestones

Each phase has an **exit test**: it is not done until that test passes.

| Phase | Name | Scope | Exit test |
|---|---|---|---|
| **0** | Foundations | Repo, playbook submodule, this document, `AGENTS.md`, CI skeleton, dependency guard, workspace layout, ADRs for D1 to D19 | CI green on an empty workspace. This document is reviewed. |
| **1** | Protocol and core engine | `spec/PROTOCOL.md` plus vectors. Core: HLC, UUIDv7, outbox, rebase, compaction, conflict policies, scheduler, memory storage, fetch transport, event API. Deterministic simulator. | 10,000 simulation seeds converge with no lost writes. Core under 12 KB gzip. |
| **2** | Reference server and conformance | `@syncline/server` on `node:http` + `node:sqlite`. Push, pull, tombstones, idempotency, LWW-field, reset, upgrade. Conformance runner usable against any URL. | The simulator runs against the real HTTP server. The conformance suite passes. |
| **3** | Redux Toolkit binding | Reducer, middleware, actions, selectors, `isSyncChange` and other matchers, status selector, `mirror` option | Example: an existing RTK todo app gains offline support in fewer than 30 changed lines. Redux and RTK version matrix green. |
| **4** | Persistent storage | IndexedDB adapter with multi-tab leader election. SQLite Turbo Module (iOS and Android) with WAL and migrations. Storage conformance suite. BYO adapter recipes. | Conformance passes on web, iOS simulator and Android API 24 + latest. Crash-injection suite passes. |
| **5** | Example apps, docs, v0.1.0 | Expo example (offline todo app with RTK), web example, README, guides (Getting started, Backend guide, Conflicts, Migrations), demo GIF | A fresh developer follows the docs to a working offline app in under 30 minutes. `v0.1.0` published with provenance. Announced. |
| **6** | Adoption features | `@syncline/react` hooks, RTK Query bridge, poke channel (SSE/WebSocket), `scopes` (partial sync), DevTools event panel | Feedback from at least 3 outside users has been handled. |
| **7** | 1.0 and beyond | Encryption wrapper, attachments queue, background sync runners, CRDT field plugin, server SDK guide for other languages | API frozen. LTS policy in effect. |

### 16.1 Order inside Phase 1 (first working slice)

1. HLC and UUIDv7, with property tests.
2. Op and record types, plus `applyOp(record, op)` (pure).
3. Memory storage and the transaction contract.
4. Outbox: append, read, remove, compaction.
5. Rebase: shadows and replay.
6. In-memory fake server in the test folder (the same logic later moves to Phase 2).
7. Sync cycle, scheduler and backoff.
8. Simulator, then run seeds and fix until they converge.

---

## 17. Open questions

| # | Question | Needed by |
|---|---|---|
| Q1 | npm scope: is `@syncline` free to register as an org? If not, fall back to `syncline-*` unscoped names. | Phase 0, before the first publish |
| Q2 | Is `node:sqlite` stable enough in the active Node LTS for the reference server? If not, the server ships with a pluggable store and uses the in-memory store for tests. | Phase 2 |
| Q3 | Default `lww-field` vs `server-order`: run the Phase 1 simulator on both and confirm the field-level HLC metadata cost on the server is acceptable. | Phase 1 |
| Q4 | Should `@syncline/storage-sqlite` also expose a raw SQL API for app queries, or stay sync-only? Lean: sync-only, to keep scope small. | Phase 4 |
| Q5 | Expo config plugin needed for the native module, or does autolinking cover it? | Phase 4 |

---

## 18. Glossary

| Term | Meaning |
|---|---|
| **Outbox** | Durable queue of local operations not yet confirmed by the server |
| **Shadow** | Last confirmed server copy of a record that has pending local ops |
| **View** | What the app reads: the shadow (or server record) with pending ops replayed |
| **Rebase** | Recomputing the view after the base changes, by replaying pending ops |
| **HLC** | Hybrid Logical Clock: a timestamp combining wall time and a counter that never goes backwards and orders events across devices |
| **Tombstone** | Server record of a delete, kept so offline clients can learn about it |
| **Cursor** | Opaque server token marking how far a client has pulled |
| **Poke** | Lightweight "something changed" signal that triggers a pull. It never carries data. |
| **Conformance suite** | Tests any backend or storage adapter can run to prove it follows the spec |
