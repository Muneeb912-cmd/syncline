// Check @syncline/redux against real Redux Toolkit versions, each installed in its own folder
// under compat/redux/, so the repo itself needs no Redux. Run `npm run build` first.
// Usage: node scripts/compat-redux.mjs [rtk1|rtk2] [--no-install]
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './lib/packages.mjs';

const args = process.argv.slice(2);
const only = args.filter((a) => !a.startsWith('--'));
const failed = [];

function run(cwd, command, argv) {
  return spawnSync(command, argv, { cwd, stdio: 'inherit', shell: process.platform === 'win32' && command === 'npm' }).status === 0;
}

for (const variant of only.length ? only : ['rtk1', 'rtk2']) {
  const dir = join(ROOT, 'compat', 'redux', variant);
  console.log(`\n== ${variant}`);
  rmSync(join(dir, 'build'), { recursive: true, force: true });
  const ok =
    (args.includes('--no-install') || run(dir, 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'])) &&
    run(dir, process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', '.']) &&
    run(dir, process.execPath, ['--test', join('build', 'compat', 'redux', 'test', 'rtk.test.js')]);
  if (!ok) failed.push(variant);
}
console.log(failed.length ? `✗ Redux compatibility: ${failed.join(', ')}` : '✓ Redux compatibility');
if (failed.length) process.exitCode = 1;
