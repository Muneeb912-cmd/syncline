# 0002. The engine owns durable state; Redux holds a projection

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D2](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Redux state lives in memory and is lost on a crash. The outbox and the data it changes must be written in one transaction, which Redux cannot provide. Some collections are too large to keep in memory.

## Options

1. Redux is the source of truth and storage persists it (redux-persist style).
2. The sync engine owns durable state in storage, and Redux holds a projection of selected collections.

## Decision

Option 2.

## Consequences

- Writes are durable and transactional.
- Each collection chooses `mirror: true | false`, so large tables can stay out of the store.
- The Redux binding must keep the projection in step through `syncline/changed` actions (ADR 0017).

## Revisit when

—
