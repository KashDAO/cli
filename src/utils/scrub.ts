/**
 * Keep credentials out of error output. A mistyped command puts a key where
 * the CLI expects something else (`--key=kash_test_…`, `kash config set
 * <key> apiKey`), and an error that repeats its input would copy it into a
 * log or an AI agent's chat.
 *
 * Applied once, where errors leave the process: `src/index.ts` to the error
 * it renders, and {@link scrubUsageErrors} to the line Commander writes
 * itself.
 */

import type { CliError, CliErrorAction } from '../errors.js';
import type { Command } from 'commander';

/** An API key or a webhook signing secret, cut short or not. A key's shown prefix is shorter. */
const PREFIXED = /kash_(?:live|test)_[A-Za-z0-9_-]{16,}|whsec_[A-Za-z0-9+/=_-]{16,}/giu;

/**
 * An agent account secret has no prefix, only a shape: 43 base64url
 * characters (`ACCOUNT_SECRET_PATTERN` in the SDK). An idempotency key or an
 * address can have it too, so it is hidden only in {@link scrubInput}.
 */
const ACCOUNT_SECRET = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu;

/** The value in Commander's `unknown option '--flag=value'`, and after a one-letter flag. */
const OPTION_VALUE = /(unknown option '-[^'=]*)=[\s\S]*'/u;
const SHORT_OPTION_VALUE = /(unknown option '-[^-'])[^']{20,}'/u;

const HIDDEN = '[hidden]';

/** Hide every API key and webhook signing secret in `text`. */
function scrubPrefixed(text: string): string {
  return text.replace(PREFIXED, HIDDEN);
}

/** Hide every credential in text that repeats what was typed, the account secret included. */
export function scrubInput(text: string): string {
  return scrubPrefixed(
    text.replace(OPTION_VALUE, "$1'").replace(SHORT_OPTION_VALUE, "$1'")
  ).replace(ACCOUNT_SECRET, HIDDEN);
}

/** Whether `text` holds an API key or a webhook signing secret. */
export function holdsKey(text: string): boolean {
  return scrubPrefixed(text) !== text;
}

/**
 * Whether a name is a credential typed in its place: it holds a key or a
 * signing secret, or is exactly an account secret, which has only a shape.
 */
export function holdsCredential(name: string): boolean {
  return holdsKey(name) || name.replace(ACCOUNT_SECRET, '') === '';
}

/**
 * Whether a profile name is refused, and not repeated, as a credential. A
 * profile made before that rule can have a name with an account secret's
 * shape: when it exists it is a name.
 */
export function isCredentialName(name: string, exists: boolean): boolean {
  return exists ? holdsKey(name) : holdsCredential(name);
}

/**
 * `error` with no credential in what it shows. Refused input is scrubbed of
 * all three; nothing was sent, so no command to repeat is in it. Other
 * errors can carry the command and the id that repeat a request that moves
 * money, which must stay exact.
 */
export function scrubError(error: CliError): CliError {
  const scrub = error.code === 'INVALID_INPUT' ? scrubInput : scrubPrefixed;
  const { suggestion } = error;
  return error.with({
    message: scrub(error.message),
    suggestion: suggestion === undefined ? undefined : scrub(suggestion),
    actionsOverride: error.actions.map((action) => scrubAction(action, scrub)),
  });
}

function scrubAction(action: CliErrorAction, scrub: (text: string) => string): CliErrorAction {
  return Object.fromEntries(
    Object.entries(action).map(([key, value]: [string, unknown]) => [
      key,
      typeof value === 'string' ? scrub(value) : value,
    ])
  ) as CliErrorAction;
}

/**
 * Scrub the usage errors Commander writes to stderr itself. A command added
 * with `addCommand` does not inherit its parent's output, so each is set.
 */
export function scrubUsageErrors(program: Command): void {
  program.configureOutput({
    writeErr: (text) => process.stderr.write(scrubInput(text)),
  });
  for (const command of program.commands) scrubUsageErrors(command);
}
