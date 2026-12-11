# 0001. No runtime third-party dependencies

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D1](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Syncline must last for years across React Native, web and Node upgrades. Most abandoned React Native libraries died partly because their dependencies drifted. The project owner also prefers no third-party libraries, for legacy and future support.

## Options

1. Use common libraries (RxJS, uuid, NetInfo, an event emitter).
2. Zero runtime dependencies: use only the language, platform APIs and the host app's own peer libraries.

## Decision

Option 2. Every published package has `"dependencies": {}`. Redux, Redux Toolkit, React and React Native are peer dependencies. Other Syncline packages are exact-version peers.

## Consequences

- We write and test about 300 lines ourselves: HLC, UUIDv7, backoff with jitter, a small event emitter.
- No transitive breakage, no supply-chain exposure through dependencies, no version conflicts with the host app, a small bundle.
- `scripts/check-packages.mjs` enforces the rule in CI.

## Revisit when

Never for runtime code. Dev tools are covered by ADR 0015.
