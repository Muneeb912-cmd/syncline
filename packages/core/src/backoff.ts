// Exponential backoff with full jitter: wait a random time between 0 and min(max, base * 2^attempt).

export interface BackoffOptions {
  /** Default 1 s. */
  baseMs?: number;
  /** Default 5 min. */
  maxMs?: number;
}

/** `random01` returns a number in [0, 1). */
export function backoffDelay(attempt: number, options: BackoffOptions, random01: () => number): number {
  const base = options.baseMs ?? 1000;
  const max = options.maxMs ?? 300_000;
  const ceiling = Math.min(max, base * Math.pow(2, Math.min(attempt, 30)));
  return Math.floor(random01() * ceiling);
}
