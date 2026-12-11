# 0014. npm workspaces and plain Node scripts for repo tooling

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D14](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

The repo needs to build, test and check several packages, without tooling that itself needs upkeep.

## Options

1. Turborepo, Nx or Lerna.
2. npm workspaces plus plain Node scripts.

## Decision

Option 2.

## Consequences

- Built into npm, so there is nothing to upgrade.
- The scripts in `scripts/` use only Node built-ins and run on Node 18+.

## Revisit when

The build takes more than 2 minutes.
