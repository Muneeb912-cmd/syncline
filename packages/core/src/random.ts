// Random bytes for IDs. Order of preference (ENGINEERING.md §10.2):
// 1. the `random` option passed by the host (a native module, or a seeded source in tests)
// 2. crypto.getRandomValues, when the platform has it (browsers, Node, not Hermes)
// 3. a Math.random fallback. IDs need to be unique, not secret, so this is safe; we warn once.

import { platform, type Logger } from './platform.js';

export type RandomBytes = (length: number) => Uint8Array;

export function resolveRandom(custom: RandomBytes | undefined, logger: Logger): RandomBytes {
  if (custom) return custom;
  const crypto = platform.crypto;
  if (crypto && typeof crypto.getRandomValues === 'function') {
    const get = crypto.getRandomValues.bind(crypto);
    return (length) => get(new Uint8Array(length));
  }
  let warned = false;
  return (length) => {
    if (!warned) {
      warned = true;
      if (logger.warn) logger.warn('syncline: crypto.getRandomValues is not available; using Math.random for IDs. Pass `random` to use a better source.');
    }
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = Math.floor(Math.random() * 256);
    return out;
  };
}
