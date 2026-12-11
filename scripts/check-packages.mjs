// Dependency guard and package.json lint.
// Enforces ENGINEERING.md D1 (zero runtime dependencies) and the package layout every
// package must share. Usage: node scripts/check-packages.mjs
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, listPackages, report } from './lib/packages.mjs';

const failures = [];
const fail = (msg) => failures.push(msg);

// Dev tools allowed at the root. Adding one is a decision (D15): update this list in the same PR
// and say why in the PR description.
const ALLOWED_DEV_DEPENDENCIES = ['typescript'];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const root = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
if (root.dependencies && Object.keys(root.dependencies).length) fail('root: "dependencies" must be empty');
for (const [name, range] of Object.entries(root.devDependencies || {})) {
  if (!ALLOWED_DEV_DEPENDENCIES.includes(name)) fail(`root: dev dependency "${name}" is not on the allowlist in scripts/check-packages.mjs`);
  if (!EXACT_VERSION.test(range)) fail(`root: dev dependency "${name}" must be pinned to an exact version, got "${range}"`);
}

const expectedExports = {
  '.': {
    import: { types: './dist/esm/index.d.ts', default: './dist/esm/index.js' },
    require: { types: './dist/cjs/index.d.ts', default: './dist/cjs/index.js' },
  },
  './package.json': './package.json',
};

for (const { dir, json: p } of listPackages()) {
  const at = `packages/${dir}`;
  const name = `@syncline/${dir}`;

  // The core rule: no runtime dependencies of any kind.
  if (!p.dependencies || typeof p.dependencies !== 'object') fail(`${at}: must declare "dependencies": {}`);
  else if (Object.keys(p.dependencies).length) fail(`${at}: runtime dependencies are not allowed (found ${Object.keys(p.dependencies).join(', ')})`);
  for (const field of ['optionalDependencies', 'bundleDependencies', 'bundledDependencies', 'devDependencies']) {
    if (p[field] && Object.keys(p[field]).length) fail(`${at}: "${field}" is not allowed (dev tools live in the root package.json)`);
  }

  // Other Syncline packages are peers on the exact same version, so apps get one copy of each.
  for (const [peer, range] of Object.entries(p.peerDependencies || {})) {
    if (peer.startsWith('@syncline/') && range !== p.version) fail(`${at}: peer "${peer}" must be "${p.version}", got "${range}"`);
  }
  for (const peer of Object.keys(p.peerDependenciesMeta || {})) {
    if (!(p.peerDependencies || {})[peer]) fail(`${at}: peerDependenciesMeta lists "${peer}", which is not a peer dependency`);
  }

  if (p.name !== name) fail(`${at}: name must be "${name}", got "${p.name}"`);
  if (p.license !== 'MIT') fail(`${at}: license must be "MIT"`);
  if (p.type !== 'module') fail(`${at}: "type" must be "module"`);
  if (p.sideEffects !== false) fail(`${at}: "sideEffects" must be false`);
  if (p.main !== './dist/cjs/index.js') fail(`${at}: "main" must be "./dist/cjs/index.js"`);
  if (p.types !== './dist/esm/index.d.ts') fail(`${at}: "types" must be "./dist/esm/index.d.ts"`);
  if (JSON.stringify(p.exports) !== JSON.stringify(expectedExports)) fail(`${at}: "exports" must match the shared layout in scripts/check-packages.mjs`);
  if (!Array.isArray(p.files) || !p.files.includes('dist')) fail(`${at}: "files" must include "dist"`);
  if (!p.repository || p.repository.directory !== at) fail(`${at}: repository.directory must be "${at}"`);
  if (!EXACT_VERSION.test(p.version || '')) fail(`${at}: version must be exact semver`);
}

report(`package rules (${listPackages().length} packages)`, failures);
