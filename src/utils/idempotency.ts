/**
 * The `Idempotency-Key` of a write: one request has one key, and a repeat
 * sends it again. It is `--idempotency-key`, else the key `kash with-retry`
 * gives every attempt of a run, else a new UUID v4, so every write has a key
 * the caller can see and reuse.
 */

import { CliValidationError } from '../errors.js';

import { currentRetryRun } from './retry-run.js';

import type { Command } from 'commander';

/** The two flags as Commander parses them. */
export type IdempotencyFlags = {
  readonly idempotencyKey?: string;
  /** Accepted for scripts written for 0.4: a key is always generated now. */
  readonly autoIdempotencyKey?: boolean;
};

/** An `Idempotency-Key` as the API takes it. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_\-:.]{1,255}$/;

/** Register both flags on a write command. */
export function withIdempotencyOptions(cmd: Command): Command {
  return cmd
    .option(
      '--idempotency-key <key>',
      'repeat the request an earlier run sent with this key; leave it out for a new request'
    )
    .option('--auto-idempotency-key', 'accepted for older scripts: a key is always generated');
}

/** A new key. */
export function newIdempotencyKey(): string {
  // `@kashdao/cli` is a published npm package and cannot depend on
  // workspace-only `@kashdao/utils`; `crypto.randomUUID()` is the primitive.
  // eslint-disable-next-line no-restricted-properties
  return crypto.randomUUID();
}

/**
 * The key a `--dry-run` shows: the one the flags name or ask for. Without
 * either flag it is `null`, because the real run makes its own.
 */
export function previewIdempotencyKey(flags: IdempotencyFlags): string | null {
  return flags.idempotencyKey === undefined && flags.autoIdempotencyKey !== true
    ? null
    : resolveIdempotencyKey(flags);
}

/** The key to send. */
export function resolveIdempotencyKey(flags: IdempotencyFlags): string {
  const { idempotencyKey } = flags;
  if (idempotencyKey === undefined) return currentRetryRun()?.key ?? newIdempotencyKey();
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new CliValidationError(
      '--idempotency-key must be 1 to 255 characters of letters, digits, _ - : and .',
      'Pass the key an earlier run printed.',
      'idempotency-key'
    );
  }
  return idempotencyKey;
}
