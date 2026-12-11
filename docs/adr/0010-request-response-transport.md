# 0010. Request/response pull and push, with an optional poke

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D10](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Sync must work through proxies, CDNs and serverless backends, and recover cleanly from dropped connections.

## Options

1. WebSocket only.
2. HTTP pull and push requests, plus an optional poke channel (WebSocket, SSE or push notification) that only triggers a pull.

## Decision

Option 2.

## Consequences

- No connection state on the server.
- Correctness never depends on the poke channel. It only shortens the delay before the next pull.

## Revisit when

—
