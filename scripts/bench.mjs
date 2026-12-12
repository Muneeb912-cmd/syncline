// Rough scaling measurements, to see how costs grow with data size. Not a pass/fail check:
// numbers depend on the machine. Run `npm run build` first. Usage: node scripts/bench.mjs
import { createSyncEngine, memoryStorage } from '@syncline/core';
import { createSyncServer } from '@syncline/server';
import { manualTimers, serverTransport } from '../test/support/harness.mjs';

const ms = async (fn) => {
  const t = performance.now();
  await fn();
  return performance.now() - t;
};
const engineFor = async (server, userId, extra = {}) => {
  const e = createSyncEngine({ storage: memoryStorage(), transport: serverTransport(server, { userId }), collections: { items: {} }, schemaVersion: 1, timers: manualTimers, ...extra });
  await e.open();
  return e;
};
/** Fill a server with `n` records through its public API, as one client of `userId`. */
async function fill(server, userId, n) {
  for (let i = 0; i < n; i += 500) {
    const ops = [];
    for (let j = i; j < Math.min(n, i + 500); j++) ops.push({ opId: `${userId}-${j}`, clientId: `c-${userId}`, seq: j + 1, collection: 'items', recordId: `${userId}-${j}`, kind: 'put', fields: { title: `item ${j}`, done: false }, baseVersion: null, hlc: `001733900000000:00000:c-${userId}` });
    const r = await server.push({ protocol: 1, schemaVersion: 1, clientId: `c-${userId}`, ops }, { userId });
    if (r.status !== 200) throw new Error(JSON.stringify(r));
  }
}

console.log('Offline writes, one at a time (time per write should stay flat):');
for (const n of [500, 1000, 2000, 4000]) {
  const e = await engineFor(createSyncServer({ collections: { items: {} } }), 'u');
  const t = await ms(async () => {
    for (let i = 0; i < n; i++) await e.put('items', { n: i });
  });
  console.log(`  ${n} writes: ${t.toFixed(0)} ms, ${(t / n).toFixed(3)} ms each`);
}

console.log('First sync (time per record should stay flat):');
for (const n of [5000, 10000, 20000]) {
  const server = createSyncServer({ collections: { items: {} } });
  await fill(server, 'u', n);
  const e = await engineFor(server, 'u');
  const t = await ms(() => e.sync());
  if ((await e.getAll('items')).length !== n) throw new Error('incomplete first sync');
  console.log(`  ${n} records: ${t.toFixed(0)} ms, ${(t / n).toFixed(4)} ms each`);
}

console.log('Idle pull on a busy server (should not depend on how much data the server holds):');
const perUser = { of: (ctx) => ctx.userId, readable: (ctx) => [ctx.userId] };
for (const n of [10000, 50000, 100000]) {
  const server = createSyncServer({ collections: { items: {} }, partitions: perUser, canRead: (ctx, r) => r.id.startsWith(`${ctx.userId}-`) });
  await fill(server, 'small', 10);
  await fill(server, 'big', n);
  let cursor = null;
  const pull = async () => {
    for (;;) {
      const r = await server.pull({ protocol: 1, schemaVersion: 1, clientId: 'x', cursor, limit: 1000 }, { userId: 'small' });
      cursor = r.body.cursor;
      if (!r.body.hasMore) return;
    }
  };
  const first = await ms(pull);
  const idle = await ms(async () => {
    for (let i = 0; i < 20; i++) await pull();
  });
  console.log(`  ${n} records of another user: first pull ${first.toFixed(1)} ms, idle pull ${(idle / 20).toFixed(3)} ms`);
}
