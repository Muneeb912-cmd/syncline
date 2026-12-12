// Shape and limit checks from spec §2 and §10. Used by the client before writing and by servers
// on every request: clients are untrusted.

import type { Fields, Json } from './types.js';

export const LIMITS = {
  idLength: 128,
  fieldKeyLength: 128,
  fieldsBytes: 256 * 1024,
  depth: 32,
} as const;

/** Object.hasOwn, which ES2019 does not have. */
export function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

const COLLECTION = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function isCollectionName(value: unknown): value is string {
  return typeof value === 'string' && COLLECTION.test(value);
}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= LIMITS.idLength;
}

function isPlainObject(value: unknown): value is { [key: string]: unknown } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Returns a problem description, or null if `value` is a JSON value within the depth limit. */
function checkJson(value: unknown, depth: number, path: string): string | null {
  if (depth > LIMITS.depth) return `${path} is nested deeper than ${LIMITS.depth} levels`;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? null : `${path} is not a finite number`;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const p = checkJson(value[i], depth + 1, `${path}[${i}]`);
      if (p) return p;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      const p = checkJson(value[key], depth + 1, `${path}.${key}`);
      if (p) return p;
    }
    return null;
  }
  return `${path} is not a JSON value`;
}

/** Validate a record's fields. Returns a problem description, or null if valid. */
export function checkFields(fields: unknown): string | null {
  if (!isPlainObject(fields)) return 'fields must be a plain object';
  for (const key of Object.keys(fields)) {
    if (key.length === 0 || key.length > LIMITS.fieldKeyLength) return `field name "${key.slice(0, 32)}" must be 1-${LIMITS.fieldKeyLength} characters`;
    if (key === 'id') return 'fields must not contain "id"';
    if (key === '__proto__') return 'fields must not contain "__proto__"';
    if (key.charAt(0) === '$') return `field name "${key}" is reserved (starts with "$")`;
    const p = checkJson(fields[key], 1, key);
    if (p) return p;
  }
  if (utf8Length(JSON.stringify(fields)) > LIMITS.fieldsBytes) return `fields are larger than ${LIMITS.fieldsBytes} bytes`;
  return null;
}

/** UTF-8 byte length of a string, without TextEncoder (not in ES2019 or Hermes everywhere). */
export function utf8Length(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Deep copy of JSON data. Storage adapters use it so callers can't mutate stored values. */
export function cloneJson<T extends Json | Fields>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Structural equality for JSON data. Key order does not matter. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  const ak = Object.keys(a as object);
  const bk = Object.keys(b as object);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!hasOwn(b as object, k)) return false;
    if (!jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}
