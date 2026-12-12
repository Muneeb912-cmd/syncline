// UUIDv7 (RFC 9562): 48-bit Unix milliseconds, version 7, 74 random bits, variant 10.
// Time-ordered, so database indexes on these IDs stay compact.

import type { RandomBytes } from './random.js';

const HEX: string[] = [];
for (let i = 0; i < 256; i++) HEX.push((i + 0x100).toString(16).slice(1));

export function uuidv7(nowMs: number, random: RandomBytes): string {
  const bytes = random(16);
  if (bytes.length < 16) throw new Error('uuidv7: random source returned fewer than 16 bytes');
  const ms = Math.max(0, Math.floor(nowMs));
  // 48-bit timestamp, big-endian. Split into high 16 and low 32 bits: bitwise ops are 32-bit.
  const high = Math.floor(ms / 0x100000000);
  const low = ms % 0x100000000;
  bytes[0] = (high >>> 8) & 0xff;
  bytes[1] = high & 0xff;
  bytes[2] = (low >>> 24) & 0xff;
  bytes[3] = (low >>> 16) & 0xff;
  bytes[4] = (low >>> 8) & 0xff;
  bytes[5] = low & 0xff;
  bytes[6] = 0x70 | ((bytes[6] as number) & 0x0f); // version 7
  bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f); // variant 10
  let s = '';
  for (let i = 0; i < 16; i++) {
    s += HEX[bytes[i] as number];
    if (i === 3 || i === 5 || i === 7 || i === 9) s += '-';
  }
  return s;
}
