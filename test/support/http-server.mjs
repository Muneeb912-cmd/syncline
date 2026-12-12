// The reference server on node:http, for tests, the simulator and the conformance command.
import { createServer } from 'node:http';
import { createHttpHandler } from '@syncline/server';
import { scenarioServer } from './vectors.mjs';

/** The DatabaseSync class, or null on a Node version without node:sqlite. */
export async function openSqlite() {
  try {
    return (await import('node:sqlite')).DatabaseSync;
  } catch {
    return null;
  }
}

/** Test-only sign-in: the bearer token is the user id. */
export const bearerUser = (req) => {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  return m ? { userId: m[1] } : null;
};

/** Listen on `port` (0: any free one), on this machine only. */
export async function listen(handler, port = 0) {
  const http = createServer(handler);
  await new Promise((resolve, reject) => http.once('error', reject).listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${http.address().port}`,
    close: () =>
      new Promise((resolve) => {
        http.close(resolve);
        http.closeAllConnections?.();
      }),
  };
}

/** For runSeed({ connect }): every simulated request is a real HTTP request. */
export async function connectHttp(server) {
  const http = await listen(createHttpHandler(server, { authenticate: bearerUser }));
  return {
    async call(method, request, ctx) {
      const res = await fetch(`${http.url}/${method}`, { method: 'POST', headers: { authorization: `Bearer ${ctx.userId}`, 'content-type': 'application/json' }, body: JSON.stringify(request) });
      return { status: res.status, body: await res.json() };
    },
    close: http.close,
  };
}

/** The reference server with the conformance control endpoint (spec/vectors/README.md). */
export async function conformanceServer({ store, port } = {}) {
  const target = scenarioServer({ store });
  const commands = {
    '/conformance/reset': (body) => target.reset(body),
    '/conformance/advance-time': (body) => target.advanceTime(body.ms),
    '/conformance/prune-tombstones': () => target.pruneTombstones(),
  };
  return listen(async (req, res) => {
    const command = commands[req.url];
    if (!command) {
      if (target.server) return createHttpHandler(target.server, { authenticate: bearerUser })(req, res);
      return res.writeHead(503).end();
    }
    let text = '';
    for await (const chunk of req) text += chunk;
    await command(JSON.parse(text));
    res.writeHead(204).end();
  }, port);
}
