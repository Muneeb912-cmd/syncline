// Runs every *.test.mjs file under test/ and packages/*/test/ with node:test.
// Run `npm run build` first: tests import the built packages, the way users do.
// Usage: node scripts/test.mjs
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, listPackages, walk } from './lib/packages.mjs';

const isTest = (p) => p.endsWith('.test.mjs');
const files = [
  ...walk(join(ROOT, 'test'), isTest),
  ...listPackages().flatMap((p) => walk(join(p.path, 'test'), isTest)),
];
if (files.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
