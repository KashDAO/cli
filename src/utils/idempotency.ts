/**
 * The `--idempotency-key` / `--auto-idempotency-key` pair every write
 * command takes.
 *
 * An explicit `--idempotency-key` wins; otherwise `--auto-idempotency-key`
 * generates a UUID v4. The command surfaces the resolved key (in its JSON
 * and its human output) so a retry after a crash or a timeout can reuse it
 * and get the API's stored first answer. With neither flag the result is
 * `undefined` and the SDK keys the request itself, which protects its own
 * retries but not a re-run of the command.
 */

import type { Command } from 'commander';

/** The flags as Commander parses them. */
export type IdempotencyFlags = {
  readonly idempotencyKey?: string;
  readonly autoIdempotencyKey?: boolean;
};

/** Register both flags on a write command. */
export function withIdempotencyOptions(cmd: Command): Command {
  return cmd
    .option('--idempotency-key <key>', 'sets the Idempotency-Key HTTP header')
    .option(
      '--auto-idempotency-key',
      'auto-generate an Idempotency-Key (UUID v4) and surface it in the response'
    );
}

/** The key to send, or `undefined` to let the SDK key the request. */
export function resolveIdempotencyKey(flags: IdempotencyFlags): string | undefined {
  if (flags.idempotencyKey !== undefined) return flags.idempotencyKey;
  if (flags.autoIdempotencyKey !== true) return undefined;
  // `@kashdao/cli` is a published npm package and cannot depend on
  // workspace-only `@kashdao/utils`; `crypto.randomUUID()` is the primitive.
  // eslint-disable-next-line no-restricted-properties
  return crypto.randomUUID();
}
