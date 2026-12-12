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

- **`config`** configures the server: `collections` with their policies, the server's wall clock `now` in milliseconds, and optional `access`, `maxClockDriftMs`, `tombstoneRetentionMs` and `minSchemaVersion`. Defaults are those of the spec. `"access": "per-user"` means each user reads and changes only the records they created; without it, every user can read and change everything.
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

## Testing your own server

```bash
npm run build
npm run conformance                                        # the reference server, over HTTP
npm run conformance -- --url http://localhost:3000/sync    # yours
```

Scenarios need a fresh server and control of its clock, so a server under test must offer a **control endpoint** next to the sync endpoint. Build it into test runs only: `reset` deletes all data.

| Request | Body | Must do |
|---|---|---|
| `POST {url}/conformance/reset` | a scenario's `config` | Delete everything and apply the config |
| `POST {url}/conformance/advance-time` | `{ "ms": 60000 }` | Move the server's clock forward |
| `POST {url}/conformance/prune-tombstones` | `{}` | Remove expired tombstones now |

Each answers with any 2xx status. Sync requests arrive with `Authorization: Bearer <user>`, where the token is the scenario's user name. From code, `runScenario` and `httpTarget` in `@syncline/server` do the same with other headers or without HTTP.
