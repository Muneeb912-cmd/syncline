# Syncline Sync Protocol, version 1

> **Status:** Draft for v1. It becomes frozen at the first public release (`v0.1.0`). After that, changes within version 1 are additive only (§12).
>
> **Normative.** This document defines what clients and servers MUST do. The test vectors in [`vectors/`](vectors/) are part of the spec: an implementation that disagrees with a vector is wrong. Where [ENGINEERING.md §7](../docs/ENGINEERING.md#7-sync-protocol-specification-v1-draft) differs, this document wins. The differences are recorded in [ADR 0020](../docs/adr/0020-protocol-v1-refinements.md).

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are used as described in RFC 2119.

---

## 1. Overview

A **client** keeps a local copy of the records it may read and a durable **outbox** of operations it has made locally. A sync cycle has two steps:

1. **Push:** send pending operations to the server, which applies them and answers per operation.
2. **Pull:** ask for every change since the client's **cursor**, a page at a time.

The server is the authority. Clients propose operations, and the server's answer decides the outcome. Every client that has pushed all its operations and pulled to the end holds exactly the server's state for the records it may read.

Both requests are `POST` with a JSON body and a JSON response, over HTTPS:

| Endpoint | Purpose |
|---|---|
| `POST {base}/push` | Send operations |
| `POST {base}/pull` | Fetch changes since a cursor |

`{base}` is any URL the backend chooses. Authentication is outside this protocol: the server MUST authenticate every request (for example with a bearer token) before doing anything else.

---

## 2. Data types

| Name | JSON type | Rules |
|---|---|---|
| **ClientId** | string | Identifies one installation. 1–128 characters. Clients SHOULD use a UUIDv7. A client MUST create a new one when its local data is wiped. `server` is reserved for changes the backend makes itself. |
| **Collection** | string | Name of a set of records. 1–64 characters, matching `^[A-Za-z][A-Za-z0-9_-]*$`. |
| **RecordId** | string | 1–128 characters. Unique within a collection. Clients SHOULD use UUIDv7 (RFC 9562). |
| **Fields** | object | The record's data, without its id. Keys are 1–128 characters and MUST NOT start with `$` (reserved) or equal `id` or `__proto__`. Values are any JSON value. |
| **Version** | string | A non-negative integer in decimal with no leading zeros (`"0"`, `"1902"`). Encoded as a string so it stays exact beyond 2^53. Compare by length first, then lexicographically. |
| **Cursor** | string or `null` | Opaque. Clients MUST store it and send it back unchanged, and MUST NOT parse it. `null` means "from the beginning". |
| **Hlc** | string | A Hybrid Logical Clock timestamp (§3). |

---

## 3. Hybrid Logical Clock

An HLC timestamp has three parts:

- **physical:** milliseconds since the Unix epoch, 0 ≤ physical < 10^15
- **counter:** 0 ≤ counter < 10^5
- **node:** the ClientId of the writer, or `server`

It is encoded as `PPPPPPPPPPPPPPP:CCCCC:node`: physical as 15 decimal digits, zero-padded; counter as 5 decimal digits, zero-padded; then the node. **Plain string comparison of two encoded HLCs gives their order.** Ties on physical and counter are broken by node, so two different writers never produce equal timestamps.

Example: `001733900000000:00003:0193b7a0-7c1e-7d2a-9f00-1a2b3c4d5e6f`

### 3.1 Generating timestamps (`now`)

Each node keeps the last timestamp it issued or received, `last`. To issue a new one, with `wall` as the local clock:

- If `wall > last.physical`: `(wall, 0)`.
- Otherwise: `(last.physical, last.counter + 1)`. If the counter would reach 10^5, use `(last.physical + 1, 0)`.

### 3.2 Receiving timestamps (`receive`)

When a node receives a timestamp `r`, with `pt = max(wall, last.physical, r.physical)`:

- If `pt` equals both `last.physical` and `r.physical`: counter = `max(last.counter, r.counter) + 1`.
- Else if `pt == last.physical`: counter = `last.counter + 1`.
- Else if `pt == r.physical`: counter = `r.counter + 1`.
- Otherwise: counter = `0`.

The same overflow rule applies. `last` becomes `(pt, counter, own node)`.

Clients MUST persist `last` so timestamps never go backwards across restarts. Clients MUST call `receive` with the `serverHlc` of every successful response. This pulls clients whose clocks are behind up to server time.

### 3.3 Clock drift on the server

A server MUST NOT trust a client's clock unboundedly. If an operation's `hlc.physical` is more than `maxClockDrift` ahead of the server's wall clock (default 1 hour), the server MUST replace that operation's timestamp with its own `now()` when it applies the operation (**re-stamping**). Otherwise the server MUST `receive` the operation's timestamp.

---

## 4. Operations

```json
{
  "opId": "0193b7e4-5a6b-7c8d-9e0f-112233445566",
  "clientId": "0193b7a0-7c1e-7d2a-9f00-1a2b3c4d5e6f",
  "seq": 42,
  "collection": "todos",
  "recordId": "0193b7e4-0000-7000-8000-000000000001",
  "kind": "patch",
  "fields": { "title": "Buy milk", "done": false },
  "baseVersion": "1871",
  "hlc": "001733900000000:00003:0193b7a0-7c1e-7d2a-9f00-1a2b3c4d5e6f"
}
```

| Field | Rules |
|---|---|
| `opId` | Unique per client, 1–128 characters. |
| `clientId` | MUST equal the request's `clientId`. |
| `seq` | Positive safe integer (≤ 2^53 − 1). **Strictly increasing per client, gaps allowed.** Clients MAY drop or merge operations before sending them (§4.2), which leaves gaps. |
| `kind` | `put`, `patch` or `delete`. |
| `fields` | Required for `put` and `patch`; MUST be absent for `delete`. |
| `baseVersion` | The server version of the record the client's change was based on, or `null` if the client has never seen the record on the server. |
| `hlc` | When the client made the change. |

### 4.1 Meaning

- **`put`**: the record becomes exactly `fields`. Fields not listed are removed. Creates the record if it does not exist. Brings a deleted record back (subject to the conflict policy, §6).
- **`patch`**: set the listed fields and leave the others alone. A patch never creates a record and, by default, never brings back a deleted one.
- **`delete`**: remove the record. The server keeps a tombstone (§8).

### 4.2 Client-side compaction

Before an operation is **sent** for the first time, a client MAY merge it with a later operation on the same record. The merged operation keeps the earlier `opId` and `seq` and takes the later `hlc`:

| Pending | New | Result |
|---|---|---|
| `patch` A | `patch` B | `patch` with A's fields then B's |
| `put` A | `patch` B | `put` with A's fields then B's |
| `put` or `patch` | `put` B | `put` B |
| `patch` | `delete` | `delete` |
| `put` with `baseVersion: null` | `delete` | both dropped (the server never knew the record) |
| `delete` | `put` B | `put` B |

Once an operation has been sent, even if no answer arrived, the client MUST NOT change or drop it except as a result of a push response. The server may already have applied it.

---

## 5. Push

### 5.1 Request

```json
{
  "protocol": 1,
  "schemaVersion": 3,
  "clientId": "0193b7a0-7c1e-7d2a-9f00-1a2b3c4d5e6f",
  "ops": [ ]
}
```

- `ops` holds 1–500 operations in ascending `seq`.
- `schemaVersion` is the app's data schema version, a positive integer. Its meaning belongs to the app. The server uses it for `UPGRADE_REQUIRED` (§9).

### 5.2 Processing

The server MUST, for each operation in order:

1. **Deduplicate.** If `seq` ≤ the highest `seq` already processed for this client, the operation is a duplicate. The server MUST NOT apply it again, and answers `duplicate` with the record's current state.
2. **Validate** shape and limits (§10). Invalid → `rejected` with code `VALIDATION`.
3. **Authorize** the operation against the authenticated user and the record. Not allowed → `rejected` with code `FORBIDDEN`.
4. **Apply** it under the collection's conflict policy (§6), and record `seq` as processed for this client.

A rejected operation also counts as processed: its `seq` is recorded, so a retry is a duplicate.

The server MAY stop early, for example on a time budget, and return results for a prefix of `ops`. Every result it returns MUST be durable before the response is sent. On an internal error the server answers with HTTP 5xx. Operations it applied before the error are answered `duplicate` when the client retries, so partial progress is safe.

### 5.3 Response

```json
{
  "results": [
    { "opId": "…", "status": "applied",   "version": "1902", "deleted": false, "fields": { } },
    { "opId": "…", "status": "merged",    "version": "1903", "deleted": false, "fields": { } },
    { "opId": "…", "status": "duplicate", "version": "1903", "deleted": true },
    { "opId": "…", "status": "conflict",  "version": "1900", "deleted": false, "fields": { } },
    { "opId": "…", "status": "rejected",  "code": "VALIDATION", "message": "title is too long" }
  ],
  "serverHlc": "001733900000123:00000:server"
}
```

| Status | Meaning | Client action |
|---|---|---|
| `applied` | The operation took effect as sent. | Remove the op. The returned state becomes the confirmed copy. |
| `merged` | The policy applied the operation partly or not at all, for example because newer fields won. | Same as `applied`. |
| `duplicate` | Already processed earlier. | Same as `applied`. |
| `conflict` | `manual` policy: the record changed since `baseVersion`, so nothing was applied. | Remove the op, keep the conflict for the app, take the returned state as confirmed. |
| `rejected` | Permanently refused. `code` is `VALIDATION`, `FORBIDDEN`, `NOT_FOUND`, `UNKNOWN_COLLECTION` or a backend-defined code in capitals. | Remove the op, roll back its local effect, tell the app. |

For every status except `rejected`, the result carries the record's state after processing: `version`, `deleted`, and `fields` when not deleted. `version` is `null` if the record has never existed on the server.

The client MUST ignore a returned state whose `version` is older than the confirmed copy it already holds.

---

## 6. Conflict policies

Each collection has one policy, set on the server. Clients do not need to know it: they only see the status and state in the answer. A server MAY offer other policies, such as custom merge code, as long as every answer uses a status from §5.3 and carries the record's state after processing.

| Policy | Rule |
|---|---|
| **`lww-field`** (default) | Per field, the write with the greater HLC wins. |
| `server-order` | Per field, the operation the server processes last wins. HLCs are not compared. |
| `server-wins` | If the record changed since `baseVersion` because of another client, the operation is ignored (`merged`). |
| `client-wins` | Every operation applies as sent, including a `patch` on a deleted record, which brings it back. |
| `manual` | Like `server-wins`, but the answer is `conflict` instead of `merged`, so the app can resolve it. |

### 6.1 `lww-field` in detail

The server stores, per record, the HLC of the last write to each field (`fieldHlc`), and for deleted records the HLC of the delete (`deleteHlc`). With `h` the operation's effective HLC (§3.3):

- **`patch`** on a live record: for each field `f` in `fields`, write it if `h > fieldHlc[f]` (or `f` has never been written).
- **`put`** on a live record: as `patch` for each listed field, and also remove every existing field not listed, where `h > fieldHlc[f]`. A removed field keeps its `fieldHlc`, so an older write cannot bring it back.
- **`delete`**: the record becomes a tombstone with `deleteHlc = max(deleteHlc, h)`. **Delete wins**: a delete applies even if some fields have greater HLCs.
- **`put`** on a deleted record: brings it back as exactly `fields` if `h > deleteHlc`. Otherwise it is ignored (`merged`).
- **`patch`** on a deleted record: ignored (`merged`). If the collection sets `resurrectOnUpdate`, it brings the record back with only the patch's fields when `h > deleteHlc`.
- **`patch`** on a record that has never existed: `merged`, with `version: null` and `deleted: true`.
- **`delete`** on a record that has never existed: creates a tombstone, so a delayed older `put` cannot create it.

### 6.2 "Changed since `baseVersion`" (`server-wins`, `manual`)

A record has changed since `baseVersion` when its current version is greater than `baseVersion` (a `null` `baseVersion` counts as older than any existing record) **and** the last write to it came from a different client. The second part stops a client's own earlier operations, still pending in the same outbox with the same `baseVersion`, from conflicting with each other.

### 6.3 Versions

Every operation that changes stored state gives the record a new version from one sequence that only ever increases, shared by every record and collection on the server. An operation that changes nothing (all fields lost, or ignored) keeps the current version and answers `merged`.

**Visibility order (servers with concurrent writers):** a pull MUST NOT return a version while a smaller version can still become visible. Otherwise a client could move its cursor past a change that commits later. A single writer, a lock around assigning versions and committing, or reading only up to a "safe" watermark all satisfy this.

---

## 7. Pull

### 7.1 Request

```json
{ "protocol": 1, "schemaVersion": 3, "clientId": "…", "cursor": "1871", "limit": 1000 }
```

`limit` is 1–1000. The server MAY return fewer.

### 7.2 Response

```json
{
  "changes": [
    { "collection": "todos", "id": "…", "version": "1904", "deleted": false, "fields": { } },
    { "collection": "todos", "id": "…", "version": "1905", "deleted": true }
  ],
  "cursor": "1905",
  "hasMore": false,
  "serverHlc": "001733900000456:00000:server"
}
```

- `changes` holds the **current state** of every record the user may read whose version is greater than the cursor, ordered by version ascending. Each record appears at most once.
- `cursor` is the position after the last change returned. If `changes` is empty, it is a cursor at least as new as the one sent.
- With `cursor: null` (first sync or reset), the server MAY leave out tombstones of records deleted **before** that first request. It MUST include tombstones of records deleted while the snapshot is paging: a record returned live on an earlier page may have been deleted since, and only its tombstone tells the client.
- **Losing access:** when a record the user could read changes so that they no longer may, the server MUST send it as `deleted: true` with its version and no `fields`. When the set of records a user may read changes for another reason, such as leaving a team, the server MUST answer the next pull with `RESET_REQUIRED`; the snapshot then adds and removes what changed. The reference server detects this with a fingerprint of the user's partitions in its opaque cursor.
- A page MAY hold fewer changes than `limit`, even none, while `hasMore` is `true`, but then its `cursor` MUST differ from the one sent. Clients MUST NOT limit the number of pages.
- Clients MUST apply one page and save its `cursor` in the same local transaction.
- A client MUST ignore changes for collections it does not know, and MUST keep fields it does not know.

### 7.3 Snapshot mode

A pull from `cursor: null` is a **snapshot**. A record that is in the client's local copy but absent from every snapshot page no longer exists for this user. When the snapshot ends (`hasMore: false`), the client MUST remove such records, and MUST rebase pending operations on them onto "does not exist". The client MUST NOT save a snapshot page's cursor until the snapshot has ended; a snapshot cut short by a crash restarts from `null`.

---

## 8. Tombstones and retention

- A deleted record stays as a tombstone (`deleted: true`, with its version) for at least `tombstoneRetention` (default 30 days).
- The server MAY then remove tombstones. It MUST remember the highest version it has removed, `prunedVersion`.
- A pull whose cursor is older than `prunedVersion` MUST fail with `RESET_REQUIRED` (§9). The client then runs a snapshot (§7.3), keeping its outbox.
- While a snapshot is paging (a pull that began at `null` and has had `hasMore: true`), the server MUST answer `RESET_REQUIRED` only if it removed a tombstone of a record deleted after the snapshot began. Removing older tombstones does not affect a snapshot, because the snapshot removes what it did not see. Otherwise pruning during a long snapshot could restart it again and again. The server keeps track of this in its opaque cursor; the reference server uses `s<start>.<position>` for snapshot cursors.
- A pull whose cursor is ahead of the server's newest version, for example after the database was restored from a backup, MUST fail with `RESET_REQUIRED`.
- The server MUST remember each client's highest processed `seq` for at least `tombstoneRetention` since that client's last push.

---

## 9. Errors

Errors other than per-operation results use an HTTP status and a JSON body `{ "code": "…", "message": "…" }`. `message` is for humans and MUST NOT contain internal details.

| HTTP | `code` | Meaning | Client behaviour |
|---|---|---|---|
| 400 | `BAD_REQUEST` | The request does not match this spec. | Stop syncing and report. This is a bug. |
| 401 / 403 | `UNAUTHORIZED` / `FORBIDDEN` | Not authenticated or not allowed at all. | Pause, ask the app for new credentials, resume when told. |
| 409 | `RESET_REQUIRED` | The cursor cannot be continued: older than retained tombstones, ahead of the server, or made before the user's access changed. | Snapshot from `null`, keep the outbox. |
| 413 | `TOO_LARGE` | The request is over a size limit. | Retry with fewer operations. |
| 426 | `UPGRADE_REQUIRED` | `protocol` or `schemaVersion` is no longer supported. | Stop syncing, keep local writes, tell the app. |
| 429 / 5xx | any | Temporary. | Retry with exponential backoff and full jitter. Honour `Retry-After` (seconds). |

---

## 10. Limits

| Item | Limit |
|---|---|
| Operations per push | 500 |
| Changes per pull | 1000 |
| Request body | 5 MiB (servers MAY lower this, answering 413) |
| Encoded size of one record's `fields` | 256 KiB |
| Nesting depth of a field value | 32 |

Servers MUST validate every request against this spec before using it. Clients are untrusted.

---

## 11. Security

- The server MUST authenticate every request and MUST authorize every operation against the record and the user. Being in a client's outbox grants nothing.
- The server MUST only return records the user may read, on both pull and push results. A push result for a record they may not read, `duplicate` included, MUST NOT reveal its `fields`.
- `clientId` is not a credential. The server SHOULD bind each `clientId` to the first user that used it, and reject its use by another user with `FORBIDDEN`.

---

## 12. Compatibility

- `protocol` is `1` for this document. Within version 1, changes are additive only: new optional request fields, new response fields, new statuses guarded by a new request flag. Clients MUST ignore unknown response fields.
- A server SHOULD support protocol N and N-1 for at least 12 months after N is released.
- New `rejected` codes MAY appear at any time. Clients MUST treat an unknown code as a permanent rejection.
