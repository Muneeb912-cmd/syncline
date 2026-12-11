# 0016. TypeScript source compiled to ES2019, with ESM and CommonJS output

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D16](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Packages must run on Hermes, older JavaScriptCore, every evergreen browser and Node 18+, with Metro, webpack, Vite and Node as consumers.

## Options

1. Ship only ESM.
2. Ship ES2019 JavaScript as both ESM and CommonJS, with `.d.ts` files.

## Decision

Option 2. `lib` is pinned to ES2019, so newer built-ins are a type error. A second type check with `nodenext` resolution catches imports without a `.js` extension.

## Consequences

- `scripts/build.mjs` runs `tsc` twice per package: `dist/esm` and `dist/cjs`.
- A smoke test loads every package by name in both formats.

## Revisit when

—
