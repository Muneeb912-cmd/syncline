# Conformance vectors

These files are part of the [protocol spec](../PROTOCOL.md). An implementation that disagrees with a vector is wrong.

| File | Tests | Who must pass |
|---|---|---|
| `hlc.json` | HLC encoding, ordering, `now()` and `receive()` (spec §3) | Clients and servers |
| `compaction.json` | Merging pending ops (spec §4.2) | Clients that compact |
| `server/*.json` | Push, pull, conflict policies, tombstones, errors (spec §5–§10) | Servers |

## Server scenarios

Each file holds `scenarios`. A scenario has a `config` and a list of `steps`, run in order against a fresh server.

```json
{
  "name": "…",
  "description": "…",
  "config": { "collections": { "todos": { "conflict": "lww-field" } }, "now": 1733900000000, "tombstoneRetentionMs": 120000 },
  "steps": [
    { "push": { "user": "u1", "body": { "protocol": 1, "…": "…" } }, "expect": { "status": 200, "body": { "results": [] } } },
    { "pull": { "user": "u1", "body": { "…": "…" } }, "expect": { "status": 200, "body": { "changes": [] } } },
    { "advanceTime": 60000 },
    { "pruneTombstones": true }
  ]
}
```

- **`config`** configures the server: `collections` with their policies, the server's wall clock `now` in milliseconds, and optional `maxClockDriftMs`, `tombstoneRetentionMs` and `minSchemaVersion`. Defaults are those of the spec.
- **`push` / `pull`** send `body` as the authenticated user `user`. `expect` is matched against `{ status, body }`.
- **`advanceTime`** moves the server's clock forward. **`pruneTombstones`** asks the server to remove tombstones older than the retention window now.

### Matching

`expect` is a **subset**: keys it lists must match, other keys are ignored (`serverHlc`, for example). Arrays must have the same length and match element by element. Two exceptions:

- A `fields` object is compared **exactly**, so a field that should be gone is caught.
- These matchers stand in for values that differ between servers, such as versions and cursors:

| Matcher | Meaning |
|---|---|
| `{ "$capture": "name" }` | Any value. Remember it as `name`. |
| `{ "$same": "name" }` | Equal to the value captured as `name`. |
| `{ "$newer": "name" }` | A version greater than the one captured as `name` (spec §2 comparison). |
| `{ "$ref": "name" }` | In a request: replaced by the value captured as `name` before sending. |

The reference runner is [`test/support/vectors.mjs`](../../test/support/vectors.mjs). Phase 2 adds a command that runs these scenarios against any server URL.
