# Architecture Decision Records

One file per decision. Records 0001–0019 come from the decision log in [ENGINEERING.md §6](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made); D*n* there is ADR *n* here.

**Adding one:** copy [0000-template.md](0000-template.md) to the next number, set the status to *Proposed*, and open a PR. A changed decision gets a new ADR that supersedes the old one. Accepted ADRs are never edited, except to mark them superseded.

| # | Decision | Status |
|---|---|---|
| [0001](0001-zero-runtime-dependencies.md) | No runtime third-party dependencies | Accepted |
| [0002](0002-engine-owns-durable-state.md) | The engine owns durable state; Redux holds a projection | Accepted |
| [0003](0003-operation-log-change-tracking.md) | Track changes with an operation log (outbox) | Accepted |
| [0004](0004-rebase-consistency-model.md) | Rebase pending operations on top of confirmed server state | Accepted |
| [0005](0005-conflict-policies.md) | Field-level last-writer-wins by HLC as the default conflict policy | Accepted |
| [0006](0006-hybrid-logical-clock.md) | Order events with a Hybrid Logical Clock; pull cursors come from the server sequence | Accepted |
| [0007](0007-client-generated-uuidv7.md) | Client-generated UUIDv7 record IDs | Accepted |
| [0008](0008-tombstones-and-reset.md) | Tombstones with a retention window, and a reset protocol | Accepted |
| [0009](0009-json-wire-format.md) | JSON over HTTP as the wire format | Accepted |
| [0010](0010-request-response-transport.md) | Request/response pull and push, with an optional poke | Accepted |
| [0011](0011-os-sqlite-turbo-module.md) | Our own Turbo Module over the operating system's built-in SQLite | Accepted |
| [0012](0012-new-architecture-only.md) | The native module targets the New Architecture only | Accepted |
| [0013](0013-monorepo-of-small-packages.md) | A monorepo of small packages | Accepted |
| [0014](0014-npm-workspaces.md) | npm workspaces and plain Node scripts for repo tooling | Accepted |
| [0015](0015-minimal-dev-tooling.md) | Minimal dev tooling: TypeScript and node:test | Accepted |
| [0016](0016-typescript-es2019-dual-output.md) | TypeScript source compiled to ES2019, with ESM and CommonJS output | Accepted |
| [0017](0017-redux-middleware-integration.md) | Integrate with Redux through middleware, a reducer and plain actions | Accepted |
| [0018](0018-network-detection.md) | Detect offline from transport failures, plus an optional app signal | Accepted |
| [0019](0019-mit-license.md) | MIT license | Accepted |
| [0020](0020-protocol-v1-refinements.md) | Protocol v1 refinements from Phase 1 | Accepted |
| [0021](0021-scaling-and-extension-points.md) | Scaling limits and extension points | Accepted |
| [0022](0022-redux-binding-design.md) | Redux binding design | Accepted |
