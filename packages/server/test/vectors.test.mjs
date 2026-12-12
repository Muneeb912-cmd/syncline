// The reference server must pass every conformance vector in spec/vectors/server/, with each
// store, and over real HTTP.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { httpTarget, memoryStore, runScenario, sqliteStore } from '@syncline/server';
import { conformanceServer, openSqlite } from '../../../test/support/http-server.mjs';
import { loadScenarios, scenarioServer } from '../../../test/support/vectors.mjs';

const Database = await openSqlite();
const stores = { memory: memoryStore, ...(Database ? { sqlite: () => sqliteStore(new Database(':memory:')) } : {}) };
const scenarios = loadScenarios();

for (const [name, store] of Object.entries(stores)) {
  describe(`vectors, ${name} store`, () => {
    const target = scenarioServer({ store });
    for (const s of scenarios) test(`${s.file}: ${s.name}`, async () => assert.equal(await runScenario(s, target), null));
  });
}

describe('vectors, over HTTP', () => {
  let http;
  let target;
  before(async () => {
    http = await conformanceServer({ store: stores.sqlite ?? stores.memory });
    target = httpTarget({ url: http.url });
  });
  after(() => http.close());
  for (const s of scenarios) test(`${s.file}: ${s.name}`, async () => assert.equal(await runScenario(s, target), null));
});
