# 0011. Our own Turbo Module over the operating system's built-in SQLite

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D11](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

React Native needs durable, transactional storage. The popular SQLite libraries are third-party dependencies.

## Options

1. Depend on op-sqlite.
2. Depend on expo-sqlite.
3. Write a small Turbo Module over the SQLite that ships with iOS (`libsqlite3`) and Android (`android.database.sqlite`), and offer op-sqlite and expo-sqlite as bring-your-own adapters.

## Decision

Option 3.

## Consequences

- Meets the no-third-party rule. Apple and Google maintain the SQLite itself.
- About six native methods: open, exec, query, transaction, close and random bytes.
- Old Android ships old SQLite (3.9 on API 24), so our SQL avoids UPSERT, `RETURNING`, window functions and JSON1.

## Revisit when

Profiling shows the OS SQLite is too slow for target workloads. Then we recommend op-sqlite as the bring-your-own adapter.
