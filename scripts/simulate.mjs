// Run the deterministic sync simulation over many seeds (ENGINEERING.md §14).
// Run `npm run build` first.
// Usage: node scripts/simulate.mjs [--seeds 500] [--start 1] [--seed 42 --verbose]
import { runSeed } from '../test/support/sim.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const verbose = args.includes('--verbose');
const one = opt('seed', null);
const start = Number(opt('start', '1'));
const count = one === null ? Number(opt('seeds', '500')) : 1;
const first = one === null ? start : Number(one);

const began = Date.now();
const failed = [];
const policies = {};
let writes = 0;
for (let seed = first; seed < first + count; seed++) {
  const r = await runSeed(seed, { verbose });
  writes += r.stats.writes;
  policies[r.stats.policy] = (policies[r.stats.policy] || 0) + 1;
  if (!r.ok) {
    failed.push(seed);
    console.error(`✗ seed ${seed} (${JSON.stringify(r.stats)})`);
    for (const f of r.failures.slice(0, 5)) console.error(`  - ${f}`);
  }
  if (!verbose && (seed - first + 1) % 500 === 0) console.log(`  ${seed - first + 1}/${count} seeds…`);
}
const secs = ((Date.now() - began) / 1000).toFixed(1);
console.log(`${count - failed.length}/${count} seeds converged, ${writes} writes, ${secs}s. Policies: ${JSON.stringify(policies)}`);
if (failed.length) {
  console.error(`✗ failing seeds: ${failed.slice(0, 20).join(', ')}${failed.length > 20 ? ', …' : ''}`);
  process.exit(1);
}
console.log('✓ simulation');
