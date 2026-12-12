# 0022. Redux binding design

- **Status:** Accepted
- **Date:** 2026-12-11
- **Builds on:** [0017](0017-redux-middleware-integration.md). Changes the draft in ENGINEERING.md §8.

## Context

ADR 0017 chose a reducer, a middleware and plain actions. Building them raised questions the draft had not answered.

## Options and decisions

| Question | Options | Chosen | Why |
|---|---|---|---|
| How to undo an optimistic write | (a) Remember the old record and put it back. (b) **Keep the stored copy and replay open writes on top.** | (b) | With (a), a change from the server that arrives during the write is lost on undo. (b) is the rebase the engine already uses. |
| Where the middleware goes | (a) `concat`. (b) **`prepend`**. | (b) | Both work at run time. With `concat`, RTK's types say a dispatched write returns the action, not a promise. Checked on RTK 1.9 and 2. |
| Types without installing Redux | (a) Redux as a dev dependency. (b) **A stand-in declaration for the build, and tests against real versions in isolated folders.** | (b) | Keeps ADR 0015. The stand-in is not published. |
| A slice the app already has | (a) Always keep our own copy too. (b) **`ownSlices`**. | (b) | No duplicate state, and the app can move over one slice at a time. |
| Order of records | (a) Order of arrival. (b) **By ID, or `sortComparer`.** | (b) | Order of arrival changes after a restart. |
| Immer | (a) Ask for it. (b) **Plain immutable updates.** | (b) | No dependency, and unchanged references are kept on purpose. |
| A write before `start()` | (a) Queue it. (b) **Reject it.** | (b) | If `start()` is never called, a queued write would wait for ever without a sign. Writes after `start()` wait for storage to open. |

Other changes:
- The draft's `durability: 'await'` is now `optimistic: false`, and `syncline/mutate` is `syncline/write`.
- The size budget of `@syncline/redux` goes from 4 KB to 5 KB gzip, measured before minifying. The first number was a guess from before the design; the code is 4.4 KB.
- The engine gains `createId(collection)`, so a new record can be shown before it is stored.

## Consequences

- A write is three actions: `write`, `changed` and `settled`. Selectors return the same references when nothing changed, so components do not render three times.
- Each change copies the collection's `entities` object, as RTK's entity adapter does. Very large collections belong outside Redux (`mirror: false`).
- `redux` must be resolvable for the types. npm and Yarn hoist it from RTK; with pnpm, an app that only lists RTK may need to add `redux`.

## Revisit when

Apps want large collections in Redux. Then consider windowed collections that load pages on demand.
