// Access to platform globals that ES2019 does not define. The tsconfig pins `lib` to ES2019,
// so everything beyond the language is declared here, minimally, and always feature-detected.

export type TimerHandle = unknown;

export interface Timers {
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export interface Logger {
  debug?(message: string, data?: unknown): void;
  info?(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
  error?(message: string, data?: unknown): void;
}

interface PlatformGlobals {
  setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
  crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
}

/** The global object, or an empty object on a runtime without `globalThis`. */
export const platform: PlatformGlobals =
  typeof globalThis === 'object' && globalThis !== null ? (globalThis as unknown as PlatformGlobals) : {};

/** Timers from the platform. Throws on first use if the platform has none, so tests and hosts can inject their own. */
export function defaultTimers(): Timers {
  const set = platform.setTimeout;
  const clear = platform.clearTimeout;
  if (!set || !clear) throw new Error('syncline: no setTimeout on this platform; pass `timers` to createSyncEngine');
  return {
    setTimeout: (fn, ms) => set.call(platform, fn, ms),
    clearTimeout: (handle) => clear.call(platform, handle),
  };
}

/** A logger that drops everything. Syncline is silent unless the app passes a logger. */
export const silentLogger: Logger = {};
