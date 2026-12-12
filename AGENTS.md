Follow `.playbook/AGENTS.md` for all engineering, Git, verification, and reporting rules.
Set `REPORTS_ROOT = ~/reports` (keep records out of this public repository; see rule 07).

## Project-Specific Rules
- Read `docs/ENGINEERING.md` before any design or code change. Decisions there (§6) are binding until superseded by an ADR in `docs/adr/`.
- **No runtime dependencies.** Every published package keeps `"dependencies": {}`. Redux, RTK, React and React Native are peer dependencies (Redux and RTK optional); other `@syncline/*` packages are exact-version peers. Import Redux/RTK as types only (`import type`). `npm run check:packages` enforces this.
- Output targets ES2019. No unguarded use of `structuredClone`, `crypto.randomUUID`, `crypto.getRandomValues`, `AbortSignal.timeout`, `Array.prototype.at`, `Object.hasOwn`, `BroadcastChannel`, `navigator.locks`.
- SQL in the native adapter must run on SQLite 3.9 (Android API 24): no UPSERT, `RETURNING`, window functions or JSON1.
- Changes to the protocol, storage schema or conflict semantics are tier **L**: they need an ADR, spec and vector updates, and a simulation run.
- Stack: TypeScript (strict), npm workspaces, `node:test`.
- Commands (Node 18+, run from the repo root):
  - `npm ci`: install (only TypeScript; `.npmrc` turns off peer auto-install and install scripts)
  - `npm run build`: build every package to `dist/esm` and `dist/cjs`
  - `npm test`: run all `*.test.mjs` files with `node:test` (needs a build first)
  - `npm run check`: typecheck, package rules (dependency guard), size budgets, API reports
  - `npm run verify`: all of the above, in order. Run it before every commit.
  - `npm run simulate -- --seeds 10000`: the deterministic simulation (needs a build first). Replay one failure with `-- --seed <n> --verbose`. `npm test` runs 200 seeds.
  - `npm run simulate -- --seeds 2000 --http --sqlite`: the same over a real HTTP server and SQLite (Node 22.13+). Run it after changing the server or a store.
  - `npm run conformance`: run the protocol scenarios over HTTP, against the reference server or `-- --url <server>`.
  - `npm run bench`: how costs grow with data size. Run it after changing the engine or a store.
  - `npm run compat:redux`: check the Redux binding against real RTK 1.9 and 2.x, installed in isolated folders. Run it after changing `@syncline/redux`.
  - `npm run api:update`: rewrite `api/*.api.md` after an intended public API change
- New decisions go in `docs/adr/` (copy `0000-template.md`).
