# 0009. JSON over HTTP as the wire format

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D9](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Syncline must work with any backend in any language, without a codec dependency.

## Options

1. Protobuf or MessagePack.
2. JSON over HTTP.

## Decision

Option 2.

## Consequences

- Every language can implement it, and it is readable when debugging.
- Server-side gzip closes most of the size gap.
- The transport interface allows a binary codec later without a protocol change.

## Revisit when

Payload size is measured as a real problem.
