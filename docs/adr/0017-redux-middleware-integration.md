# 0017. Integrate with Redux through middleware, a reducer and plain actions

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D17](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

The binding must work with Redux 4 and 5 and Redux Toolkit 1.9 and 2.x, without pinning the host app's version.

## Options

1. A store enhancer.
2. A wrapper around `configureStore`.
3. Middleware, a reducer and plain action creators, with no runtime import of Redux.

## Decision

Option 3.

## Consequences

- Middleware is the most stable Redux extension point, unchanged since 2015.
- Types come from `import type` only, so the build has no runtime link to Redux.
- Every action is serializable and follows the Flux Standard Action shape.

## Revisit when

—
