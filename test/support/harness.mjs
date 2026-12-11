// Test helpers: connect engines to an in-process server, with a JSON round trip like a real wire.
import { syncError } from '@syncline/core';

/** A transport that calls `server` directly. `ctx` identifies the user. */
export function serverTransport(server, ctx = { userId: 'user-1' }) {
  async function call(method, request) {
    const res = await server[method](JSON.parse(JSON.stringify(request)), ctx);
    const body = JSON.parse(JSON.stringify(res.body));
    if (res.status === 200) return body;
    const code = { 400: 'BAD_RESPONSE', 401: 'AUTH', 403: 'AUTH', 409: 'RESET_REQUIRED', 413: 'TOO_LARGE', 426: 'UPGRADE_REQUIRED' }[res.status] ?? 'RETRY';
    throw syncError(code, `HTTP ${res.status}: ${body.code}`);
  }
  return { push: (r) => call('push', r), pull: (r) => call('pull', r) };
}

/** Timers that never fire on their own; tests drive syncs explicitly. */
export const manualTimers = { setTimeout: () => 0, clearTimeout: () => {} };

/** A counter-based random source, so ids are reproducible. */
export function seededRandom(seed = 1) {
  let s = seed >>> 0 || 1;
  return (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
      out[i] = s & 0xff;
    }
    return out;
  };
}
