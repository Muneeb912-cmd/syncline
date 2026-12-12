// A quick slice of the deterministic simulation on every test run. CI's nightly job runs
// 10,000 seeds (npm run simulate -- --seeds 10000). Set SYNCLINE_SIM_SEEDS to change the count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore, sqliteStore } from '@syncline/server';
import { connectHttp, openSqlite } from './support/http-server.mjs';
import { runSeed } from './support/sim.mjs';

const seeds = Number(process.env.SYNCLINE_SIM_SEEDS || 200);

test(`simulation: ${seeds} seeds converge with no lost writes`, async () => {
  const failed = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const r = await runSeed(seed);
    if (!r.ok) failed.push(`seed ${seed}: ${r.failures[0]}`);
  }
  assert.deepEqual(failed, [], 'reproduce with: node scripts/simulate.mjs --seed <n> --verbose');
});

test('the same seeds end in the same state over real HTTP, with SQLite where Node has it', async () => {
  const Database = await openSqlite();
  const store = Database ? () => sqliteStore(new Database(':memory:')) : memoryStore;
  for (let seed = 1; seed <= 40; seed++) {
    const direct = await runSeed(seed, { inOrder: true });
    const real = await runSeed(seed, { inOrder: true, store, connect: connectHttp });
    assert.deepEqual(real.failures, [], `seed ${seed}: node scripts/simulate.mjs --seed ${seed} --http --sqlite --verbose`);
    assert.equal(real.digest, direct.digest, `seed ${seed}: the server's data differs`);
  }
});
