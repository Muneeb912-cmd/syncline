// Smoke test for every package's published entry points. It loads each package by name, through
// its "exports" map, as both ES module and CommonJS, the way an app would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { listPackages } from '../scripts/lib/packages.mjs';

const require = createRequire(import.meta.url);

for (const { json } of listPackages()) {
  test(`${json.name}: ESM and CommonJS builds load and match`, async () => {
    const esm = await import(json.name);
    const cjs = require(json.name);
    assert.deepEqual(Object.keys(cjs).sort(), Object.keys(esm).sort(), 'both builds export the same names');
    assert.equal(esm.VERSION, json.version, 'VERSION matches package.json');
    assert.equal(cjs.VERSION, json.version, 'VERSION matches package.json');
  });
}
