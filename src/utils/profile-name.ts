/**
 * The one rule for a profile name: the config file's profile keys and the
 * agent account files (`<profile>.json`) both follow it, so a file name
 * that fails it is never a profile's.
 */

import { z } from 'zod';

/**
 * Profile-name reserved words. Even though the regex below already
 * blocks the most-dangerous shapes (no `[`, no `<`, no whitespace),
 * the `__proto__` / `constructor` / `prototype` strings ARE allowed
 * by `[A-Za-z0-9_.-]+` — and using them as keys on a plain object
 * (`file.profiles`) walks the prototype chain on read. The denylist
 * makes the prototype-walk impossible at the schema layer.
 *
 * Defence-in-depth: the file format already uses `Object.create(null)`
 * boundaries downstream where possible, but pinning the validator
 * here makes the invariant grep-discoverable.
 */
const RESERVED_PROFILE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

/** Names a file system reads as this folder and the one above it. */
const PATH_SEGMENTS = new Set(['.', '..']);

/** Profile name validator — keeps file structure deterministic. */
export const profileNameSchema = z
  .string()
  .min(1, 'profile name cannot be empty')
  .max(64, 'profile name must be ≤ 64 characters')
  .regex(/^[A-Za-z0-9_.-]+$/, 'profile name allows letters, digits, underscore, dot, and dash only')
  .refine((name) => !RESERVED_PROFILE_NAMES.has(name), {
    message:
      'profile name uses a reserved word (__proto__, constructor, prototype) — would walk the object prototype chain',
  })
  .refine((name) => !PATH_SEGMENTS.has(name), {
    message: 'profile name cannot be "." or ".."',
  });

/** Whether `name` is a valid profile name. */
export function isProfileName(name: string): boolean {
  return profileNameSchema.safeParse(name).success;
}
