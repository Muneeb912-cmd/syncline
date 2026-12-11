// The reference server must pass every conformance vector in spec/vectors/server/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSyncServer } from '@syncline/server';
import { loadScenarios, runScenario } from '../../../test/support/vectors.mjs';

for (const scenario of loadScenarios()) {
  test(`vector ${scenario.file}: ${scenario.name}`, async () => {
    const { now, ...config } = scenario.config;
    let time = now;
    const server = createSyncServer({ ...config, now: () => time });
    const problems = await runScenario(scenario, {
      call: (kind, user, body) => server[kind](body, { userId: user }),
      advanceTime: (ms) => {
        time += ms;
      },
      pruneTombstones: () => server.pruneTombstones(),
    });
    assert.deepEqual(problems, []);
  });
}
