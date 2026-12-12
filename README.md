# Syncline

Offline-first data sync for React Native and the web. It works with any backend, has **no runtime dependencies** and connects directly to **Redux Toolkit**.

> **Status: in development, nothing published yet.** The protocol ([spec/PROTOCOL.md](spec/PROTOCOL.md)), the core engine, a reference server (HTTP, SQLite) and the [Redux Toolkit binding](packages/redux/README.md) exist. The persistent storage adapters do not yet. The plan is in [docs/ENGINEERING.md](docs/ENGINEERING.md).

## What it will do

- A durable outbox, so writes made offline are never lost
- Pull/push sync against **any** backend that implements a small, documented HTTP protocol, with a conformance suite to prove it
- Conflict handling per collection (field-level last-writer-wins by default)
- Synced data appears in your Redux store as `createEntityAdapter`-shaped state
- Storage on the OS's built-in SQLite (iOS/Android), IndexedDB (web) or your own adapter

## Development

Requires Node 18 or later.

```bash
git clone --recurse-submodules https://github.com/Muneeb912-cmd/syncline.git
cd syncline
npm ci
npm run verify   # build, test, typecheck, dependency guard, size budgets, API reports
npm run simulate -- --seeds 1000   # longer run of the deterministic sync simulation
```

Design decisions are recorded in [docs/adr/](docs/adr/README.md).

## License

[MIT](LICENSE)
