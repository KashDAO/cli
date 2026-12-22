/**
 * Error advice for the account-scoped resources of market creation (market
 * conversations and market requests).
 *
 * `toCliError`'s advice for a 404 and a 409 is about markets and trades.
 * For these resources a 404 is also what another account's resource
 * answers (by design, so ids cannot be probed), and a 409's message says
 * what to do next, so both get their own suggestion; the envelope's `code`
 * is unchanged.
 */

import { CliError, toCliError } from '../errors.js';

/**
 * Map `cause` with `toCliError`, then replace the advice of a `NOT_FOUND`
 * or `CONFLICT`. `showCommand` is the concrete command that reads the
 * resource again (e.g. `kash requests show <id>`), offered on a conflict.
 */
export function toAccountResourceCliError(
  cause: unknown,
  showCommand: string | undefined
): CliError {
  // Already worded by the command that threw it.
  if (cause instanceof CliError) return cause;
  const mapped = toCliError(cause);
  if (mapped.code === 'NOT_FOUND') {
    return new CliError(mapped.message, {
      code: 'NOT_FOUND',
      suggestion:
        "Check the id. With a partner key, pass the --account it belongs to: an unknown id and another account's get the same answer.",
      ...(mapped.requestId === undefined ? {} : { requestId: mapped.requestId }),
      cause: mapped.cause,
    });
  }
  if (mapped.code === 'CONFLICT') {
    return new CliError(mapped.message, {
      code: 'CONFLICT',
      suggestion:
        'The message says what to do next: continue the conversation, or read the resource again and retry.',
      ...(mapped.requestId === undefined ? {} : { requestId: mapped.requestId }),
      actionsOverride:
        showCommand === undefined
          ? []
          : [{ type: 'run_command', command: showCommand, description: 'Read it as it is now.' }],
      cause: mapped.cause,
    });
  }
  return mapped;
}
