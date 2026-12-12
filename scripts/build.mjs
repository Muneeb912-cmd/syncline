// Builds every package to dist/esm (ES modules) and dist/cjs (CommonJS), with .d.ts files.
// The JavaScript has no comments; the .d.ts files keep them.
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
  // verbatimModuleSyntax forbids emitting CommonJS from ESM syntax, so it is
  // switched off for that build only. The ESM build and `npm run typecheck` keep it on.
  const formats = [
    ['esm', ['--module', 'es2020']],
    ['cjs', ['--module', 'commonjs', '--verbatimModuleSyntax', 'false']],
  ];
  for (const [format, flags] of formats) {
    const out = ['-p', project, '--outDir', join(dist, format), ...flags];
    // JavaScript without comments: apps ship it, and the size budget measures it. The source
    // maps point at src/, which is published, so the comments are still there when debugging.
    run([...out, '--removeComments']);
    // Then the .d.ts files again, with comments: editors show them as documentation.
    run([...out, '--emitDeclarationOnly']);
  }
  writeFileSync(join(dist, 'cjs', 'package.json'), '{ "type": "commonjs" }\n');
  console.log(`built ${pkg.json.name}`);
}
