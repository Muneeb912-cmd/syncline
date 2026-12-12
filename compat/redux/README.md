# Redux compatibility tests

Checks `@syncline/redux` against real Redux Toolkit versions: types, RTK's development checks, and the example app.

| Folder | Versions | Module format |
|---|---|---|
| `rtk1` | RTK 1.9, Redux 4, React 18 | CommonJS |
| `rtk2` | RTK 2, Redux 5, React 19 | ES modules |

```bash
npm run build
npm run compat:redux            # both
npm run compat:redux -- rtk2    # one
```

Each folder has its own `package.json` and lockfile, so these packages never become dependencies of the repo (ADR 0015, ADR 0022).
