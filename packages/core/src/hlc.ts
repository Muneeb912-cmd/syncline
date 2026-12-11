// Hybrid Logical Clock (spec §3). Encoded so plain string comparison gives the order:
// 15-digit physical milliseconds, 5-digit counter, then the node id.

export interface Hlc {
  physical: number;
  counter: number;
  node: string;
}

const MAX_PHYSICAL = 1e15;
const MAX_COUNTER = 1e5;
const HLC = /^(\d{15}):(\d{5}):(.{1,128})$/;

function pad(n: number, width: number): string {
  const s = String(n);
  return s.length >= width ? s : '0'.repeat(width - s.length) + s;
}

export function encodeHlc(h: Hlc): string {
  if (!Number.isInteger(h.physical) || h.physical < 0 || h.physical >= MAX_PHYSICAL) throw new RangeError(`hlc: physical out of range: ${h.physical}`);
  if (!Number.isInteger(h.counter) || h.counter < 0 || h.counter >= MAX_COUNTER) throw new RangeError(`hlc: counter out of range: ${h.counter}`);
  if (!h.node || h.node.length > 128) throw new RangeError('hlc: node must be 1-128 characters');
  return `${pad(h.physical, 15)}:${pad(h.counter, 5)}:${h.node}`;
}

/** Parse an encoded HLC, or return null if it is malformed. */
export function decodeHlc(s: unknown): Hlc | null {
  if (typeof s !== 'string') return null;
  const m = HLC.exec(s);
  if (!m) return null;
  return { physical: Number(m[1]), counter: Number(m[2]), node: m[3] as string };
}

export function compareHlc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface HlcClock {
  /** Issue a new timestamp, greater than every one issued or received before. */
  now(): string;
  /** Merge a timestamp received from another node. */
  receive(remote: string): void;
  /** The last timestamp issued or received, encoded, for persisting. */
  last(): string | null;
}

export interface HlcClockOptions {
  node: string;
  /** Wall clock in milliseconds. */
  wallClock: () => number;
  /** Last timestamp from a previous run, so time never goes backwards across restarts. */
  last?: string | null;
}

/** Step past (physical, counter) by one, following the counter-overflow rule. */
function bump(physical: number, counter: number): [number, number] {
  return counter + 1 >= MAX_COUNTER ? [physical + 1, 0] : [physical, counter + 1];
}

export function createHlcClock(options: HlcClockOptions): HlcClock {
  const { node, wallClock } = options;
  const restored = options.last ? decodeHlc(options.last) : null;
  let physical = restored ? restored.physical : 0;
  let counter = restored ? restored.counter : 0;
  let hasLast = restored !== null;

  const wall = () => Math.max(0, Math.floor(wallClock()));

  return {
    now() {
      const w = wall();
      if (!hasLast || w > physical) {
        physical = w;
        counter = 0;
      } else {
        [physical, counter] = bump(physical, counter);
      }
      hasLast = true;
      return encodeHlc({ physical, counter, node });
    },
    receive(remote) {
      const r = decodeHlc(remote);
      if (!r) return;
      const w = wall();
      const pt = Math.max(w, hasLast ? physical : 0, r.physical);
      let c: number;
      if (hasLast && pt === physical && pt === r.physical) c = Math.max(counter, r.counter) + 1;
      else if (hasLast && pt === physical) c = counter + 1;
      else if (pt === r.physical) c = r.counter + 1;
      else c = 0;
      if (c >= MAX_COUNTER) [physical, counter] = [pt + 1, 0];
      else [physical, counter] = [pt, c];
      hasLast = true;
    },
    last() {
      return hasLast ? encodeHlc({ physical, counter, node }) : null;
    },
  };
}
