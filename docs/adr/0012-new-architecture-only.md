# 0012. The native module targets the New Architecture only

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D12](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

React Native 0.76 made the New Architecture the default, and 0.82 removed the legacy architecture.

## Options

1. Support both the old bridge and Turbo Modules.
2. Turbo Modules only.

## Decision

Option 2.

## Consequences

- Half the native testing.
- Apps still on the old architecture can use the pure-JS packages with a bring-your-own storage adapter.

## Revisit when

—
