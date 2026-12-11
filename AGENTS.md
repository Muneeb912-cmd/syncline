Follow `.playbook/AGENTS.md` for all engineering, Git, verification, and reporting rules.
Set `REPORTS_ROOT = ~/reports` (keep records out of this public repository; see rule 07).

## Project-Specific Rules
- Read `docs/ENGINEERING.md` before any design or code change. Decisions there (§6) are binding until superseded by an ADR in `docs/adr/`.
- **No runtime dependencies.** Every published package keeps `"dependencies": {}`. Redux, RTK, React and React Native are optional peer dependencies only. Import Redux/RTK as types only (`import type`).
- Output targets ES2019. No unguarded use of `structuredClone`, `crypto.randomUUID`, `crypto.getRandomValues`, `AbortSignal.timeout`, `Array.prototype.at`, `Object.hasOwn`, `BroadcastChannel`, `navigator.locks`.
- SQL in the native adapter must run on SQLite 3.9 (Android API 24): no UPSERT, `RETURNING`, window functions or JSON1.
- Changes to the protocol, storage schema or conflict semantics are tier **L**: they need an ADR, spec and vector updates, and a simulation run.
- Stack: TypeScript (strict), npm workspaces, `node:test`.
- Build / Test commands: to be added in Phase 0 (`npm run build`, `npm test`, `npm run check`).
