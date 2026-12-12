// Runs the protocol's conformance scenarios (spec/vectors/server/) against any server. The format
// is described in spec/vectors/README.md. Works over HTTP with httpTarget(), or in-process with a
// target of your own.

import { compareVersion } from '@syncline/core';

type Json = { [key: string]: unknown };

export interface ConformanceScenario {
  name: string;
  config: Json;
  steps: Json[];
}

export interface ConformanceTarget {
  /** Start over: no data, configured as the scenario says. */
  reset(config: Json): Promise<void> | void;
  /** Send one request as `user`. */
  call(kind: 'push' | 'pull', user: string, body: unknown): Promise<{ status: number; body: unknown }>;
  /** Move the server's clock forward. */
  advanceTime(ms: number): Promise<void> | void;
  /** Remove tombstones older than the retention window now. */
  pruneTombstones(): Promise<unknown> | unknown;
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function resolveRefs(value: unknown, captures: Map<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, captures));
  if (!isObject(value)) return value;
  if ('$ref' in value) {
    const name = String(value.$ref);
    if (!captures.has(name)) throw new Error(`unknown $ref "${name}"`);
    return captures.get(name);
  }
  // fromEntries defines every key as plain data, "__proto__" included.
  return Object.fromEntries(Object.keys(value).map((k) => [k, resolveRefs(value[k], captures)]));
}

/** JSON with sorted keys at every level, to compare values whatever their key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (!isObject(v)) return String(JSON.stringify(v));
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}

/** Check `actual` against `expected`, a subset with matchers. Returns a problem, or null. */
function match(expected: unknown, actual: unknown, captures: Map<string, unknown>, path: string): string | null {
  const got = canonical(actual);
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return `${path}: expected ${expected.length} items, got ${got}`;
    for (let i = 0; i < expected.length; i++) {
      const p = match(expected[i], actual[i], captures, `${path}[${i}]`);
      if (p) return p;
    }
    return null;
  }
  if (!isObject(expected)) return canonical(expected) === got ? null : `${path}: expected ${canonical(expected)}, got ${got}`;
  if ('$capture' in expected) {
    if (actual === undefined) return `${path}: missing (to capture as ${String(expected.$capture)})`;
    captures.set(String(expected.$capture), actual);
    return null;
  }
  if ('$same' in expected) {
    const want = canonical(captures.get(String(expected.$same)));
    return want === got ? null : `${path}: expected the same as ${String(expected.$same)} (${want}), got ${got}`;
  }
  if ('$newer' in expected) {
    const than = captures.get(String(expected.$newer)) as string | null;
    return typeof actual === 'string' && compareVersion(actual, than) > 0 ? null : `${path}: expected a version newer than ${String(expected.$newer)} (${String(than)}), got ${got}`;
  }
  if (!isObject(actual)) return `${path}: expected an object, got ${got}`;
  for (const k of Object.keys(expected)) {
    // `fields` is compared exactly: a subset match would hide fields that should be gone.
    const exact = k === 'fields' && isObject(expected[k]);
    const p = exact
      ? canonical(expected[k]) === canonical(actual[k]) ? null : `${path}.fields: expected ${canonical(expected[k])}, got ${canonical(actual[k])}`
      : match(expected[k], actual[k], captures, `${path}.${k}`);
    if (p) return p;
  }
  return null;
}

/** Run one scenario from a fresh server. Resolves with the first problem, or null if it passes. */
export async function runScenario(scenario: ConformanceScenario, target: ConformanceTarget): Promise<string | null> {
  const captures = new Map<string, unknown>();
  await target.reset(scenario.config);
  for (let i = 0; i < scenario.steps.length; i++) {
    const step = scenario.steps[i] as Json;
    if ('advanceTime' in step) await target.advanceTime(step.advanceTime as number);
    else if ('pruneTombstones' in step) await target.pruneTombstones();
    else {
      const kind = 'push' in step ? 'push' : 'pull';
      const { user, body } = step[kind] as { user: string; body: unknown };
      const problem = match(step.expect, await target.call(kind, user, resolveRefs(body, captures)), captures, `step ${i + 1} (${kind})`);
      if (problem) return problem;
    }
  }
  return null;
}

export interface HttpTargetOptions {
  /** The sync endpoint: requests go to `{url}/push` and `{url}/pull`. */
  url: string;
  /** The test control endpoint (spec/vectors/README.md). Default `{url}/conformance`. */
  controlUrl?: string;
  /** Headers that sign in as a scenario's user. Default `Authorization: Bearer <user>`. */
  headersFor?: (user: string) => { [name: string]: string };
}

type Fetch = (url: string, init: { method: string; headers: { [name: string]: string }; body: string }) => Promise<{ status: number; text(): Promise<string> }>;

/** A target for a running server. It needs the control endpoint, so use a test instance only: it deletes all data. */
export function httpTarget(options: HttpTargetOptions): ConformanceTarget {
  const base = options.url.replace(/\/+$/, '');
  const control = (options.controlUrl ?? `${base}/conformance`).replace(/\/+$/, '');
  const headersFor = options.headersFor ?? ((user: string) => ({ authorization: `Bearer ${user}` }));
  async function post(url: string, body: unknown, headers: { [name: string]: string } = {}) {
    const res = await (globalThis as unknown as { fetch: Fetch }).fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text };
  }
  async function command(name: string, body: unknown) {
    const r = await post(`${control}/${name}`, body);
    if (r.status < 200 || r.status > 299) throw new Error(`control endpoint ${control}/${name} answered HTTP ${r.status}`);
  }
  return {
    reset: (config) => command('reset', config),
    advanceTime: (ms) => command('advance-time', { ms }),
    pruneTombstones: () => command('prune-tombstones', {}),
    async call(kind, user, body) {
      const r = await post(`${base}/${kind}`, body, headersFor(user));
      try {
        return { status: r.status, body: JSON.parse(r.text) as unknown };
      } catch {
        return { status: r.status, body: r.text };
      }
    },
  };
}
