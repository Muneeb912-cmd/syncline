// Transport contract and the default fetch-based transport (spec §5, §7, §9).

import { syncError, type SyncErrorCode } from './errors.js';
import { platform, type Timers } from './platform.js';
import type { PullRequest, PullResponse, PushRequest, PushResponse } from './types.js';

/**
 * Sends protocol requests. Resolve with the parsed response body for a successful request.
 * For anything else, reject with a SyncError (see `syncError`) so the engine knows whether to
 * retry, pause, reset or stop: NETWORK, RETRY, AUTH, RESET_REQUIRED, UPGRADE_REQUIRED,
 * TOO_LARGE or BAD_RESPONSE.
 */
export interface Transport {
  push(request: PushRequest): Promise<PushResponse>;
  pull(request: PullRequest): Promise<PullResponse>;
}

// Minimal fetch types: ES2019 has none, and we only need this much.
export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}
export type FetchLike = (
  url: string,
  init: { method: string; headers: { [name: string]: string }; body: string; signal?: unknown },
) => Promise<FetchResponseLike>;

interface AbortControllerLike {
  signal: unknown;
  abort(): void;
}

export interface FetchTransportOptions {
  /** Base URL. Requests go to `${url}/push` and `${url}/pull`. */
  url: string;
  /** Called before every request, for example to add an Authorization header. */
  getHeaders?: () => { [name: string]: string } | Promise<{ [name: string]: string }>;
  /** Defaults to the global fetch. */
  fetch?: FetchLike;
  /** Abort a request after this long. Default 30 s. Needs AbortController; skipped without it. */
  timeoutMs?: number;
  timers?: Timers;
}

const STATUS_CODES: { [status: number]: SyncErrorCode } = {
  400: 'BAD_RESPONSE',
  401: 'AUTH',
  403: 'AUTH',
  409: 'RESET_REQUIRED',
  413: 'TOO_LARGE',
  426: 'UPGRADE_REQUIRED',
  429: 'RETRY',
};

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

export function fetchTransport(options: FetchTransportOptions): Transport {
  const base = options.url.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function post<T>(path: string, body: unknown): Promise<T> {
    const doFetch = options.fetch ?? (platform as { fetch?: FetchLike }).fetch;
    if (!doFetch) throw syncError('NETWORK', 'syncline: no fetch on this platform; pass `fetch` to fetchTransport');
    const headers = { 'content-type': 'application/json', accept: 'application/json', ...(options.getHeaders ? await options.getHeaders() : {}) };

    const Abort = (platform as { AbortController?: new () => AbortControllerLike }).AbortController;
    const controller = Abort ? new Abort() : null;
    const timers = options.timers ?? (platform.setTimeout && platform.clearTimeout ? { setTimeout: platform.setTimeout.bind(platform), clearTimeout: platform.clearTimeout.bind(platform) } : null);
    const timer = controller && timers ? timers.setTimeout(() => controller.abort(), timeoutMs) : null;

    let res: FetchResponseLike;
    let text: string;
    try {
      res = await doFetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body), ...(controller ? { signal: controller.signal } : {}) });
      text = await res.text();
    } catch (err) {
      throw syncError('NETWORK', `syncline: request to ${path} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (timer !== null && timers) timers.clearTimeout(timer);
    }

    if (res.status >= 200 && res.status < 300) {
      try {
        return JSON.parse(text) as T;
      } catch {
        throw syncError('BAD_RESPONSE', `syncline: ${path} returned invalid JSON`);
      }
    }
    let code = STATUS_CODES[res.status] ?? (res.status >= 500 ? 'RETRY' : 'BAD_RESPONSE');
    // 409 is RESET_REQUIRED only when the body says so; another 409 is a protocol error.
    if (res.status === 409 && !/"RESET_REQUIRED"/.test(text)) code = 'BAD_RESPONSE';
    throw syncError(code, `syncline: ${path} returned HTTP ${res.status}`, code === 'RETRY' ? retryAfterMs(res.headers.get('retry-after')) : undefined);
  }

  return {
    push: (request) => post<PushResponse>('/push', request),
    pull: (request) => post<PullResponse>('/pull', request),
  };
}
