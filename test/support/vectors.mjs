// Loads the conformance scenarios in spec/vectors/server/, and runs them in-process.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSyncServer } from '@syncline/server';
import { ROOT } from '../../scripts/lib/packages.mjs';

export function loadScenarios() {
  const dir = join(ROOT, 'spec', 'vectors', 'server');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .flatMap((file) => JSON.parse(readFileSync(join(dir, file), 'utf8')).scenarios.map((s) => ({ file, ...s })));
}

/** One partition per user: what a scenario's `"access": "per-user"` asks for. */
export const perUser = { of: (ctx) => ctx.userId, readable: (ctx) => [ctx.userId] };

/** A server set up the way scenarios need: reset by config, with a clock that tests control. */
export function scenarioServer({ store } = {}) {
  let time = 0;
  const target = {
    server: null,
    reset({ now, access, ...config }) {
      time = now;
      target.server = createSyncServer({ ...config, ...(access === 'per-user' ? { partitions: perUser } : {}), ...(store ? { store: store() } : {}), now: () => time });
    },
    call: (kind, user, body) => target.server[kind](body, { userId: user }),
    advanceTime(ms) {
      time += ms;
    },
    pruneTombstones: () => target.server.pruneTombstones(),
  };
  return target;
}
