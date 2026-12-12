// Web server adapters for createSyncServer: one for node:http, Express, Fastify and Connect, and
// one for runtimes built on the Fetch API (Next.js, Hono, Deno, Bun, Cloudflare Workers).
// Types are structural, so the package needs neither @types/node nor any framework.

import type { HttpResult, RequestContext, SyncServer } from './server.js';

type Awaitable<T> = T | Promise<T>;
type Headers = { [name: string]: string };

export interface HandlerOptions<Req, Ctx extends RequestContext> {
  /** Identify the user from the request, for example from its bearer token. Return null to answer 401. */
  authenticate: (req: Req) => Awaitable<Ctx | null>;
  /** The path before `/push` and `/pull`, for example `/sync`. Default: none. */
  basePath?: string;
  /** Larger bodies get 413, and clients retry with fewer ops. Default 5 MiB (spec §10). */
  maxBodyBytes?: number;
  /** Web origins that may call the server from a browser, or `*`. Default: none, no CORS headers. */
  allowedOrigins?: string[] | '*';
  /** Failures behind a 500 answer. Default console.error. */
  onError?: (err: unknown) => void;
}

export interface NodeRequestLike {
  method?: string | undefined;
  url?: string | undefined;
  headers: { [name: string]: string | string[] | undefined };
  /** Set when a framework has already parsed the JSON body. */
  body?: unknown;
  on(event: string, listener: (arg: never) => void): unknown;
}

export interface NodeResponseLike {
  writeHead(status: number, headers: Headers): unknown;
  end(body?: string): unknown;
}

export interface FetchRequestLike {
  method: string;
  url: string;
  headers: { get(name: string): string | null };
  body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>; cancel(): Promise<void> } } | null;
}

interface Platform {
  TextDecoder: new (label: string, options: { fatal: boolean }) => { decode(bytes: Uint8Array): string };
  Response: new (body: string | null, init: { status: number; headers: Headers }) => unknown;
  console?: { error(...args: unknown[]): void };
}
const platform = globalThis as unknown as Platform;

const fail = (status: number, code: string, message: string): HttpResult => ({ status, body: { code, message } });
const TOO_LARGE = fail(413, 'TOO_LARGE', 'request body is too large');

/** Collects body chunks up to a limit, then parses them as UTF-8 JSON. */
class BodyBuffer {
  private chunks: Uint8Array[] = [];
  private size = 0;
  constructor(private readonly max: number) {}
  /** Returns false once the body is over the limit. */
  add(chunk: Uint8Array): boolean {
    this.size += chunk.length;
    if (this.size > this.max) {
      this.chunks = [];
      return false;
    }
    this.chunks.push(chunk);
    return true;
  }
  parse(): unknown {
    const all = new Uint8Array(this.size);
    let at = 0;
    for (const c of this.chunks) {
      all.set(c, at);
      at += c.length;
    }
    return JSON.parse(new platform.TextDecoder('utf-8', { fatal: true }).decode(all));
  }
}

interface Incoming<Req> {
  req: Req;
  method: string;
  path: string;
  origin: string | null;
  contentLength: string | null;
  /** The parsed body, or null if it is over the limit. Throws if it is not JSON. */
  readBody(max: number): Promise<{ value: unknown } | null>;
}

interface Outgoing {
  status: number;
  headers: Headers;
  body: string | null;
}

/** The part both adapters share. Resolves null when the path is not ours. */
function createHandler<Req, Ctx extends RequestContext>(server: SyncServer<Ctx>, options: HandlerOptions<Req, Ctx>) {
  const base = `/${options.basePath ?? ''}`.replace(/\/+/g, '/').replace(/\/$/, '');
  const max = options.maxBodyBytes ?? 5 * 1024 * 1024;
  const origins = options.allowedOrigins ?? [];
  const onError = options.onError ?? ((err: unknown) => platform.console?.error('syncline server:', err));

  async function answer(incoming: Incoming<Req>, kind: 'push' | 'pull'): Promise<HttpResult> {
    const ctx = await options.authenticate(incoming.req);
    if (!ctx) return fail(401, 'UNAUTHORIZED', 'authentication required');
    if (incoming.contentLength !== null && Number(incoming.contentLength) > max) return TOO_LARGE;
    let body: { value: unknown } | null;
    try {
      body = await incoming.readBody(max);
    } catch {
      return fail(400, 'BAD_REQUEST', 'body must be JSON');
    }
    return body ? server[kind](body.value, ctx) : TOO_LARGE;
  }

  return async (incoming: Incoming<Req>): Promise<Outgoing | null> => {
    const kind = incoming.path === `${base}/push` ? 'push' : incoming.path === `${base}/pull` ? 'pull' : null;
    if (!kind) return null;
    const headers: Headers = { 'cache-control': 'no-store' };
    if (origins.length) headers.vary = 'Origin';
    const allowed = incoming.origin !== null && (origins === '*' || origins.includes(incoming.origin));
    if (allowed) headers['access-control-allow-origin'] = incoming.origin as string;

    if (incoming.method === 'OPTIONS' && allowed) {
      headers['access-control-allow-methods'] = 'POST';
      headers['access-control-allow-headers'] = 'authorization, content-type';
      headers['access-control-max-age'] = '600';
      return { status: 204, headers, body: null };
    }
    let result: HttpResult;
    if (incoming.method !== 'POST') {
      headers.allow = 'POST';
      result = fail(405, 'BAD_REQUEST', 'use POST');
    } else {
      try {
        result = await answer(incoming, kind);
      } catch (err) {
        onError(err);
        result = fail(500, 'INTERNAL', 'internal error');
      }
    }
    headers['content-type'] = 'application/json; charset=utf-8';
    // The rest of an oversized body is not read, so the connection cannot be reused.
    if (result.status === 413 || result.status === 401) headers.connection = 'close';
    return { status: result.status, headers, body: JSON.stringify(result.body) };
  };
}

/** A request listener for `http.createServer`, which also works as Express or Connect middleware. */
export function createHttpHandler<Req extends NodeRequestLike, Ctx extends RequestContext = RequestContext>(server: SyncServer<Ctx>, options: HandlerOptions<Req, Ctx>) {
  const handle = createHandler(server, options);
  const header = (req: Req, name: string) => {
    const v = req.headers[name];
    return typeof v === 'string' ? v : null;
  };
  return async (req: Req, res: NodeResponseLike, next?: () => void): Promise<void> => {
    const out = await handle({
      req,
      method: req.method ?? 'GET',
      path: (req.url ?? '/').split('?')[0] as string,
      origin: header(req, 'origin'),
      contentLength: header(req, 'content-length'),
      readBody: (max) =>
        req.body !== undefined
          ? Promise.resolve({ value: req.body })
          : new Promise((resolve, reject) => {
              const buffer = new BodyBuffer(max);
              let over = false;
              req.on('data', (chunk: Uint8Array) => {
                if (over || buffer.add(chunk)) return;
                over = true; // keep discarding data, so the 413 can be sent
                resolve(null);
              });
              req.on('end', () => {
                if (over) return;
                try {
                  resolve({ value: buffer.parse() });
                } catch (err) {
                  reject(err as Error);
                }
              });
              req.on('error', (err: Error) => reject(err));
              req.on('close', () => reject(new Error('request closed')));
            }),
    });
    if (out) {
      res.writeHead(out.status, out.headers);
      res.end(out.body ?? undefined);
    } else if (next) next();
    else {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(fail(404, 'NOT_FOUND', 'not found').body));
    }
  };
}

/**
 * A handler for runtimes built on the Fetch API. `Response` is the platform's Response type:
 * `createFetchHandler<Request, Response>(server, { ... })`.
 */
export function createFetchHandler<Req extends FetchRequestLike, Res = unknown, Ctx extends RequestContext = RequestContext>(server: SyncServer<Ctx>, options: HandlerOptions<Req, Ctx>) {
  const handle = createHandler(server, options);
  return async (req: Req): Promise<Res> => {
    const out = (await handle({
      req,
      method: req.method,
      path: (/^[a-z]+:\/\/[^/?#]*([^?#]*)/i.exec(req.url)?.[1] ?? req.url) || '/',
      origin: req.headers.get('origin'),
      contentLength: req.headers.get('content-length'),
      async readBody(max) {
        const buffer = new BodyBuffer(max);
        const reader = req.body?.getReader();
        while (reader) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && !buffer.add(value)) {
            await reader.cancel();
            return null;
          }
        }
        return { value: buffer.parse() };
      },
    })) ?? { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(fail(404, 'NOT_FOUND', 'not found').body) };
    return new platform.Response(out.body, { status: out.status, headers: out.headers }) as Res;
  };
}
