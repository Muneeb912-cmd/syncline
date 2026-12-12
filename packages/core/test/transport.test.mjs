import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchTransport, isSyncError } from '@syncline/core';

function fakeFetch(status, body, headers = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return { status, headers: { get: (n) => headers[n.toLowerCase()] ?? null }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
  fn.calls = calls;
  return fn;
}

const pushReq = { protocol: 1, schemaVersion: 1, clientId: 'c', ops: [] };

test('posts JSON to {url}/push and {url}/pull with the app headers', async () => {
  const fetch = fakeFetch(200, { results: [], serverHlc: 'x' });
  const t = fetchTransport({ url: 'https://api.example.com/sync/', fetch, getHeaders: async () => ({ authorization: 'Bearer t' }) });
  assert.deepEqual(await t.push(pushReq), { results: [], serverHlc: 'x' });
  await t.pull({ protocol: 1, schemaVersion: 1, clientId: 'c', cursor: null, limit: 10 });
  assert.equal(fetch.calls[0].url, 'https://api.example.com/sync/push');
  assert.equal(fetch.calls[1].url, 'https://api.example.com/sync/pull');
  assert.equal(fetch.calls[0].init.method, 'POST');
  assert.equal(fetch.calls[0].init.headers.authorization, 'Bearer t');
  assert.equal(fetch.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), pushReq);
});

const cases = [
  [400, '{"code":"BAD_REQUEST"}', 'BAD_RESPONSE'],
  [401, '', 'AUTH'],
  [403, '', 'AUTH'],
  [409, '{"code":"RESET_REQUIRED"}', 'RESET_REQUIRED'],
  [409, '{"code":"OTHER"}', 'BAD_RESPONSE'],
  [413, '', 'TOO_LARGE'],
  [426, '', 'UPGRADE_REQUIRED'],
  [429, '', 'RETRY'],
  [503, '', 'RETRY'],
  [404, '', 'BAD_RESPONSE'],
];
for (const [status, body, code] of cases) {
  test(`HTTP ${status} ${body} becomes ${code}`, async () => {
    const t = fetchTransport({ url: 'https://x', fetch: fakeFetch(status, body) });
    await assert.rejects(t.push(pushReq), (e) => isSyncError(e) && e.code === code);
  });
}

test('Retry-After is passed on in milliseconds', async () => {
  const t = fetchTransport({ url: 'https://x', fetch: fakeFetch(429, '', { 'retry-after': '7' }) });
  await assert.rejects(t.push(pushReq), (e) => e.code === 'RETRY' && e.retryAfterMs === 7000);
});

test('a network failure becomes NETWORK, invalid JSON becomes BAD_RESPONSE', async () => {
  const down = fetchTransport({ url: 'https://x', fetch: async () => { throw new TypeError('Network request failed'); } });
  await assert.rejects(down.push(pushReq), (e) => e.code === 'NETWORK' && /Network request failed/.test(e.message));
  const garbled = fetchTransport({ url: 'https://x', fetch: fakeFetch(200, '<html>') });
  await assert.rejects(garbled.push(pushReq), (e) => e.code === 'BAD_RESPONSE');
});

test('aborts a request that takes longer than timeoutMs', async () => {
  let aborted = false;
  const fetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    });
  const t = fetchTransport({ url: 'https://x', fetch, timeoutMs: 10 });
  await assert.rejects(t.push(pushReq), (e) => e.code === 'NETWORK');
  assert.ok(aborted);
});
