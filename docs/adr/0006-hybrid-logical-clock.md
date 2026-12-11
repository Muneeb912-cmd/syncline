# 0006. Order events with a Hybrid Logical Clock; pull cursors come from the server sequence

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D6](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Device clocks are often wrong by minutes or days. Conflict handling needs an order between devices, and pulling needs a resumable position.

## Options

1. The device wall clock.
2. Server timestamps only.
3. Vector clocks.
4. A Hybrid Logical Clock (HLC) for ordering, and the server's own sequence for cursors.

## Decision

Option 4.

## Consequences

- HLC values stay close to wall time, never go backwards and order events across devices despite skew.
- The HLC is encoded so plain string comparison gives the right order.
- The server rejects HLCs too far ahead of its own clock (default 1 hour), and the client re-stamps them.
- Cursors never use time, so clock skew cannot skip or repeat changes.
- Vector clocks were rejected because they grow with the number of devices.

## Revisit when

—
