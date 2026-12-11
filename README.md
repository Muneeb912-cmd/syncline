# Syncline

Offline-first data sync for React Native and the web. It works with any backend, has **no runtime dependencies** and connects directly to **Redux Toolkit**.

> **Status: design phase.** No code has been published yet. The full engineering plan (research, architecture, protocol, decisions, phases) is in [docs/ENGINEERING.md](docs/ENGINEERING.md).

## What it will do

- A durable outbox, so writes made offline are never lost
- Pull/push sync against **any** backend that implements a small, documented HTTP protocol, with a conformance suite to prove it
- Conflict handling per collection (field-level last-writer-wins by default)
- Synced data appears in your Redux store as `createEntityAdapter`-shaped state
- Storage on the OS's built-in SQLite (iOS/Android), IndexedDB (web) or your own adapter

## License

[MIT](LICENSE)
