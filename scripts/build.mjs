// Builds every package to dist/esm (ES modules) and dist/cjs (CommonJS), with .d.ts files.
// Usage: node scripts/build.mjs
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, listPackages } from './lib/packages.mjs';

const tsc = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function run(args) {
  const r = spawnSync(process.execPath, [tsc, ...args], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

for (const pkg of listPackages()) {
  const dist = join(pkg.path, 'dist');
  const project = join(pkg.path, 'tsconfig.json');
  rmSync(dist, { recursive: true, force: true });
  run(['-p', project, '--outDir', join(dist, 'esm'), '--module', 'es2020']);
  // verbatimModuleSyntax forbids emitting CommonJS from ESM syntax, so it is
  // switched off for this build only. The ESM build and `npm run typecheck` keep it on.
  run(['-p', project, '--outDir', join(dist, 'cjs'), '--module', 'commonjs', '--verbatimModuleSyntax', 'false']);
  writeFileSync(join(dist, 'cjs', 'package.json'), '{ "type": "commonjs" }\n');
  console.log(`built ${pkg.json.name}`);
}
