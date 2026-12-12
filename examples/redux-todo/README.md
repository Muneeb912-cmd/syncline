# Adding sync to a Redux Toolkit todo app

`before/` is an ordinary RTK app. `after/` is the same app with Syncline. Compare them:

```bash
git diff --no-index examples/redux-todo/before examples/redux-todo/after
```

- **22 lines added, 22 removed.** The new lines are the engine setup (`sync.ts`) and the store wiring. The removed ones are the slice's reducers.
- **`App.tsx` is the same file.** `todosSlice.ts` exports the same names, so components do not change.

The example uses `memoryStorage`, so it works offline but forgets everything on a restart. Keeping data across restarts needs a persistent storage adapter (Phase 4 of the plan).

`npm run compat:redux` runs both versions against RTK 1.9 and 2.x.
