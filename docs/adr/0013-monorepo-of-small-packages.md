# 0013. A monorepo of small packages

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D13](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Web-only users must not download native code, and Redux and React users should install only what they use.

## Options

1. One package with subpath exports.
2. Several small packages in one repository.

## Decision

Option 2: `core`, `redux`, `react`, `storage-indexeddb`, `storage-sqlite` and `server`.

## Consequences

- All packages share one version number at first.
- Syncline packages depend on each other as exact-version peers, so an app gets one copy of each.

## Revisit when

—
