# @syncline/server

The server side of the Syncline protocol: conflict handling, access rules, storage and HTTP, on Node built-ins with no dependencies.

> Not published yet. See the [engineering plan](../../docs/ENGINEERING.md) for the design and roadmap.

## Quick start

```js
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite'; // Node 22.13 or later
import { createHttpHandler, createSyncServer, sqliteStore } from '@syncline/server';

const sync = createSyncServer({
  collections: { todos: {} },
  store: sqliteStore(new DatabaseSync('sync.db')),
  // Every user syncs only their own records.
  partitions: { of: (ctx) => ctx.userId, readable: (ctx) => [ctx.userId] },
});

const handler = createHttpHandler(sync, {
  basePath: '/sync',
  authenticate: async (req) => {
    const user = await verifyToken(req.headers.authorization); // your code
    return user ? { userId: user.id } : null;
  },
});

createServer(handler).listen(3000);
setInterval(() => sync.pruneTombstones(), 60 * 60 * 1000);
```

`createHttpHandler` also works as Express middleware. For Next.js, Hono, Deno, Bun or Workers, use `createFetchHandler`.

**Without `partitions`, every signed-in user can read and change every record.**

## Make it yours

| You want | Use |
|---|---|
| Teams, projects or tenants | `partitions`: `of` picks a new record's partition, `readable` lists a user's partitions |
| Read-only members, roles | `authorize(ctx, op, current)` |
| Hide some records inside a partition | `canRead(ctx, record)` |
| Refuse bad data | `validate(op, ctx)` returns a message |
| Your own merge rule | `collections: { docs: { conflict: ({ op, current, ctx }) => ... } }` |
| Change records from the backend | `sync.write([{ kind: 'patch', collection, id, fields }])` |
| React to changes | `onCommit({ records, clientId })` |
| Another database | Implement `ServerStore` |

Hooks may be async. They run inside the write transaction, so keep them fast.

A custom conflict rule, merging tags from both sides:

```js
conflict: ({ op, current }) => {
  if (op.kind !== 'patch' || current.deleted || !op.fields.tags) return 'apply';
  const tags = [...new Set([...(current.fields.tags ?? []), ...op.fields.tags])];
  return { fields: { ...current.fields, ...op.fields, tags } };
}
```

It runs only when another client changed the record since the op was made. Return `'apply'`, `'ignore'`, `'conflict'` (the app decides) or `{ fields }`.

## Good to know

- A record stays in its partition. To move it, delete it and create a new one.
- When a user's partitions change, their devices sync from the start once. Records they can no longer read are removed.
- Several processes can share one SQLite file, each with its own connection.
- To check a backend of your own against the protocol, see [spec/vectors](../../spec/vectors/README.md).
