# 0015. Minimal dev tooling: TypeScript and node:test

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D15](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Runtime purity is the hard rule (ADR 0001). Keeping dev tools minimal also means CI rarely breaks on a tool upgrade.

## Options

1. Jest, ESLint, Prettier, tsup and Changesets.
2. TypeScript only, `node:test` and `node:assert`, `tsc` builds, and our own scripts for releases, size and API checks.

## Decision

Option 2. The only dev dependency is `typescript`, pinned to an exact version. Example apps may use Expo or the RN CLI, because they are apps, not library dependencies.

## Consequences

- `scripts/check-packages.mjs` keeps an allowlist of root dev dependencies. Adding one needs a PR that explains why.
- `.npmrc` turns off auto-install of peer dependencies and blocks install scripts.

## Revisit when

A dev tool would save more time than it costs to maintain.
