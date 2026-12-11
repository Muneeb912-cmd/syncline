// Server versions are decimal integer strings (spec §2), compared without BigInt (ES2020).

const VERSION = /^(0|[1-9][0-9]*)$/;

export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && VERSION.test(value);
}

/** Compare two versions. `null` (never existed) is older than every version. Returns -1, 0 or 1. */
export function compareVersion(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : 1;
}

/** The version after `v`. */
export function nextVersion(v: string): string {
  // Add one to a decimal string, digit by digit.
  const digits = v.split('');
  let i = digits.length - 1;
  while (i >= 0) {
    if (digits[i] !== '9') {
      digits[i] = String(Number(digits[i]) + 1);
      return digits.join('');
    }
    digits[i] = '0';
    i--;
  }
  return '1' + digits.join('');
}
