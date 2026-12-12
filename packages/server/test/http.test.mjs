import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createSyncEngine, fetchTransport, memoryStorage } from '@syncline/core';
import { createFetchHandler, createHttpHandler, createSyncServer } from '@syncline/server';
import { bearerUser, listen } from '../../../test/support/http-server.mjs';
import { manualTimers } from '../../../test/support/harness.mjs';

const pullBody = { protocol: 1, schemaVersion: 1, clientId: 'c', cursor: null, limit: 10 };
const auth = { authorization: 'Bearer ann', 'content-type': 'application/json' };
const errors = [];
const common = { basePath: '/sync', maxBodyBytes: 2000, allowedOrigins: ['https://app.example'], onError: (e) => errors.push(e) };
const makeServer = () => createSyncServer({ collections: { todos: {} } });

/** Both adapters must behave the same, so both run the same tests. */
const adapters = {
  createHttpHandler: async () => {
    const http = await listen(createHttpHandler(makeServer(), { ...common, authenticate: (req) => { if (req.headers['x-boom']) throw new Error('boom'); return bearerUser(req); } }));
    return { send: (path, init) => fetch(`${http.url}${path}`, init), close: http.close };
  },
  createFetchHandler: async () => {
    const handler = createFetchHandler(makeServer(), { ...common, authenticate: (req) => { if (req.headers.get('x-boom')) throw new Error('boom'); return bearerUser({ headers: { authorization: req.headers.get('authorization') ?? '' } }); } });
    return { send: (path, init) => handler(new Request(`https://api.example${path}`, init)), close: async () => {} };
  },
};

for (const [name, setup] of Object.entries(adapters)) {
  describe(name, () => {
    let t;
    before(async () => (t = await setup()));
    after(() => t.close());
    const post = (path, body, headers = auth) => t.send(path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

    test('answers push and pull under the base path only', async () => {
      const res = await post('/sync/pull?x=1', pullBody);
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).changes, []);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal((await post('/pull', pullBody)).status, 404);
      assert.equal((await t.send('/sync/pull', { method: 'GET' })).status, 405);
    });

    test('rejects missing credentials, bad JSON and oversized bodies', async () => {
      assert.equal((await post('/sync/pull', pullBody, {})).status, 401);
      assert.equal((await post('/sync/pull', '{nope')).status, 400);
      assert.equal((await post('/sync/push', JSON.stringify({ pad: 'x'.repeat(3000) }))).status, 413);
    });

    test('hides internal errors', async () => {
      errors.length = 0;
      const res = await post('/sync/pull', pullBody, { ...auth, 'x-boom': '1' });
      assert.equal(res.status, 500);
      assert.ok(!(await res.text()).includes('boom'));
      assert.equal(errors[0].message, 'boom');
    });
  });
}

// fetch() will not send an Origin header of our choice, so these use node:http and Request-likes.
const raw = (url, options, chunks = []) =>
  new Promise((resolve, reject) => {
    const req = request(url, options, (res) => {
      let text = '';
      res.on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    for (const c of chunks) req.write(c);
    req.end();
  });

test('CORS: only listed origins get headers', async (t) => {
  const http = await listen(createHttpHandler(makeServer(), { ...common, authenticate: bearerUser }));
  t.after(http.close);
  const preflight = (origin) => raw(`${http.url}/sync/push`, { method: 'OPTIONS', headers: { origin } });
  const good = await preflight('https://app.example');
  assert.equal(good.status, 204);
  assert.equal(good.headers['access-control-allow-origin'], 'https://app.example');
  const bad = await preflight('https://evil.example');
  assert.equal(bad.status, 405);
  assert.equal(bad.headers['access-control-allow-origin'], undefined);
});

test('a chunked body without content-length is still limited', async (t) => {
  const http = await listen(createHttpHandler(makeServer(), { ...common, authenticate: bearerUser }));
  t.after(http.close);
  const res = await raw(`${http.url}/sync/push`, { method: 'POST', headers: { authorization: 'Bearer ann', 'transfer-encoding': 'chunked' } }, ['{"a":"', 'x'.repeat(1500), 'x'.repeat(1500), '"}']);
  assert.equal(res.status, 413);
});

test('works as middleware: a parsed body is used, other paths go to next()', async () => {
  const handler = createHttpHandler(makeServer(), { ...common, authenticate: () => ({ userId: 'ann' }) });
  const sent = {};
  const res = { writeHead: (status) => (sent.status = status), end: (body) => (sent.body = body) };
  await handler({ method: 'POST', url: '/sync/pull', headers: {}, body: pullBody, on() {} }, res);
  assert.equal(sent.status, 200);
  let passed = false;
  await handler({ method: 'GET', url: '/home', headers: {}, on() {} }, res, () => (passed = true));
  assert.ok(passed);
});

test('two real engines sync over HTTP, each user seeing only their own data', async (t) => {
  const server = createSyncServer({ collections: { todos: {} }, partitions: { of: (ctx) => ctx.userId, readable: (ctx) => [ctx.userId] } });
  const http = await listen(createHttpHandler(server, { authenticate: bearerUser }));
  t.after(http.close);
  const engine = async (user) => {
    const e = createSyncEngine({ storage: memoryStorage(), transport: fetchTransport({ url: http.url, getHeaders: () => ({ authorization: `Bearer ${user}` }) }), collections: { todos: {} }, schemaVersion: 1, timers: manualTimers });
    await e.open();
    return e;
  };
  const [phone, laptop, other] = [await engine('ann'), await engine('ann'), await engine('bob')];
  const todo = await phone.put('todos', { title: 'milk' });
  assert.equal((await phone.sync()).ok, true);
  await laptop.sync();
  await other.sync();
  assert.deepEqual(await laptop.getAll('todos'), [todo]);
  assert.deepEqual(await other.getAll('todos'), []);
});
