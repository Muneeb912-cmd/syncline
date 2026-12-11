// Runner for the protocol conformance vectors in spec/vectors/server/ (format: spec/vectors/README.md).
// `call(kind, user, body)` sends one request and resolves with { status, body }. Phase 2 points the
// same runner at a real HTTP server.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersion } from '@syncline/core';
import { ROOT } from '../../scripts/lib/packages.mjs';

export function loadScenarios() {
  const dir = join(ROOT, 'spec', 'vectors', 'server');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .flatMap((file) => JSON.parse(readFileSync(join(dir, file), 'utf8')).scenarios.map((s) => ({ file, ...s })));
}

function resolveRefs(value, captures) {
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, captures));
  if (value && typeof value === 'object') {
    if ('$ref' in value) {
      if (!(value.$ref in captures)) throw new Error(`unknown $ref "${value.$ref}"`);
      return captures[value.$ref];
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveRefs(v, captures);
    return out;
  }
  return value;
}

/** Check `actual` against `expected` (a subset with matchers). Returns a problem or null. */
function match(expected, actual, captures, path) {
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    if ('$capture' in expected) {
      if (actual === undefined) return `${path}: missing (to capture as ${expected.$capture})`;
      captures[expected.$capture] = actual;
      return null;
    }
    if ('$same' in expected) return JSON.stringify(actual) === JSON.stringify(captures[expected.$same]) ? null : `${path}: expected same as ${expected.$same} (${JSON.stringify(captures[expected.$same])}), got ${JSON.stringify(actual)}`;
    if ('$newer' in expected) return typeof actual === 'string' && compareVersion(actual, captures[expected.$newer]) > 0 ? null : `${path}: expected a version newer than ${expected.$newer} (${captures[expected.$newer]}), got ${JSON.stringify(actual)}`;
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return `${path}: expected an object, got ${JSON.stringify(actual)}`;
    for (const [k, v] of Object.entries(expected)) {
      // `fields` is compared exactly: a subset match would hide fields that should be gone.
      if (k === 'fields' && v && typeof v === 'object' && !Array.isArray(v)) {
        if (JSON.stringify(sortKeys(actual[k])) !== JSON.stringify(sortKeys(v))) return `${path}.fields: expected ${JSON.stringify(v)}, got ${JSON.stringify(actual[k])}`;
        continue;
      }
      const p = match(v, actual[k], captures, `${path}.${k}`);
      if (p) return p;
    }
    return null;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return `${path}: expected ${expected.length} items, got ${JSON.stringify(actual)}`;
    for (let i = 0; i < expected.length; i++) {
      const p = match(expected[i], actual[i], captures, `${path}[${i}]`);
      if (p) return p;
    }
    return null;
  }
  return JSON.stringify(expected) === JSON.stringify(actual) ? null : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

function sortKeys(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
}

/**
 * Run one scenario. `env` provides call(kind, user, body), advanceTime(ms) and pruneTombstones().
 * Returns a list of problems (empty when the scenario passes).
 */
export async function runScenario(scenario, env) {
  const captures = {};
  for (let i = 0; i < scenario.steps.length; i++) {
    const step = scenario.steps[i];
    if ('advanceTime' in step) {
      await env.advanceTime(step.advanceTime);
      continue;
    }
    if ('pruneTombstones' in step) {
      await env.pruneTombstones();
      continue;
    }
    const kind = 'push' in step ? 'push' : 'pull';
    const { user, body } = step[kind];
    const res = await env.call(kind, user, resolveRefs(body, captures));
    const problem = match(step.expect, res, captures, `step ${i + 1} (${kind})`);
    if (problem) return [problem];
  }
  return [];
}
