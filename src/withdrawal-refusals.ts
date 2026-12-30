/**
 * What `kash withdraw` says about each refusal of a withdrawal, whether the
 * quote names it (`GET /v1/withdrawals/quote`, `refusal`) or the create
 * answers it (`POST /v1/withdrawals`).
 *
 * Both go one way: the quote's refusal is turned into the SDK error the
 * create would have thrown, by the status the API answers its code with, and
 * then mapped as any API error is. So the same refusal has the same code,
 * exit status and advice before and after the request is sent.
 *
 * The generic advice for a conflict or a bad request is written for trades,
 * so every code here carries its own. A `403` or `401` keeps what
 * `toCliError` says: that advice is already by code.
 * `tests/unit/withdrawal-refusals.private.test.ts` holds this table to every
 * refusal the API can answer.
 */

import { classifyHttpError, KashError } from '@kashdao/sdk';

import { apiCodePage, CliError, toCliError } from './errors.js';
import { nextCommand } from './utils/next-command.js';

type RefusalEntry = {
  /** The HTTP status the create answers this code with. */
  readonly status: number;
  /** What to do, when the advice for the status alone would be wrong. */
  readonly advice?: string | (() => string);
};

/** A `Map` because the code comes from a response body (see `FORBIDDEN_ADVICE`). */
const WITHDRAWAL_REFUSALS: ReadonlyMap<string, RefusalEntry> = new Map(
  Object.entries({
    VALIDATION_FAILED: {
      status: 400,
      advice: 'Check the amount, the network and that the address belongs to that network.',
    },
    WITHDRAWAL_BELOW_MINIMUM: {
      status: 400,
      advice: 'Withdraw more: the message says what the amount has to cover.',
    },
    DESTINATION_NOT_SUPPORTED: {
      status: 422,
      advice:
        'This account cannot withdraw to this network. Withdraw to a Solana address, or choose another --network.',
    },
    WITHDRAWAL_NETWORK_DISABLED: {
      status: 422,
      advice:
        'Withdrawals to this network are paused. Choose another --network, or try again later.',
    },
    // Withdrawals are off here, or not open to this key: the route is hidden.
    RESOURCE_NOT_FOUND: {
      status: 404,
      advice:
        'Withdrawals through the API are not open here at the moment. Withdraw in the Kash app, or try again later.',
    },
    RECIPIENT_NOT_ALLOWED: {
      status: 422,
      advice:
        'Kash cannot send to this address, and retrying will not help. Use another address you control.',
    },
    INSUFFICIENT_BALANCE: {
      status: 409,
      advice: () =>
        `See what is available with \`${nextCommand('balance')}\`, then withdraw less or deposit more.`,
    },
    DAILY_LIMIT_EXCEEDED: {
      status: 409,
      advice:
        'The account has a limit for any 24 hours. Withdraw less, or wait until earlier withdrawals are 24 hours old.',
    },
    WITHDRAWAL_WALLET_UNAVAILABLE: {
      status: 409,
      advice: () =>
        `The account has no wallet to send from yet. Run \`${nextCommand('account show')}\` until it lists a deposit address, then try again.`,
    },
    IDEMPOTENCY_KEY_CONFLICT: {
      status: 409,
      advice:
        'This --idempotency-key already made a withdrawal with another amount or destination. Repeat it with the same ones, or leave the option out to make a new withdrawal.',
    },
    WITHDRAWAL_EARLY_ACCESS_REQUIRED: { status: 403 },
    ACCOUNT_API_SUSPENDED: { status: 403 },
    INSUFFICIENT_SCOPE: { status: 403 },
    API_KEY_REVOKED: { status: 401 },
    API_KEY_EXPIRED: { status: 401 },
    API_KEY_INVALID: { status: 401 },
  } satisfies Record<string, RefusalEntry>)
);

/** A code this version does not know: a conflict, with no page to send the reader to. */
const UNKNOWN_REFUSAL_STATUS = 409;

/** The CLI codes of an API answer that refused the withdrawal itself. */
const REFUSED_CODES: ReadonlySet<string> = new Set(['CONFLICT', 'INVALID_INPUT', 'NOT_FOUND']);

/**
 * Map an API answer that refused a withdrawal. Anything else (no answer, a
 * server error) passes through `toCliError`. `repeats` says an earlier run or
 * attempt may have sent the same withdrawal: its refusal is then not proof
 * that nothing was withdrawn, and is not worded as one.
 */
export function withdrawalError(
  cause: unknown,
  { repeats }: { readonly repeats: boolean } = { repeats: false }
): CliError {
  const mapped = toCliError(cause);
  // No status: the SDK refused the call itself, so there is no API code to explain.
  if (!(cause instanceof KashError) || cause.statusCode === undefined) return mapped;
  if (!REFUSED_CODES.has(mapped.code)) return mapped;
  const page = apiCodePage(cause.code);
  const entry = WITHDRAWAL_REFUSALS.get(cause.code)?.advice;
  const advice = typeof entry === 'function' ? entry() : entry;
  const wait = cause.retryAfterSeconds;
  return new CliError(mapped.message, {
    code: mapped.code,
    exitCode: mapped.exitCode,
    recoverable: mapped.recoverable,
    suggestion:
      `${repeats ? '' : 'Nothing was withdrawn. '}${advice ?? page.hint.trimStart()}`.trimEnd() ||
      undefined,
    ...(wait === undefined ? {} : { retryAfterMs: wait * 1000 }),
    ...(mapped.requestId === undefined ? {} : { requestId: mapped.requestId }),
    ...page.options,
    cause,
  });
}

/** The refusal a quote names, as the error the create would have been. Nothing was sent. */
export function quoteRefusalError(refusal: {
  readonly code: string;
  readonly detail: string;
}): CliError {
  return withdrawalError(
    classifyHttpError({
      status: WITHDRAWAL_REFUSALS.get(refusal.code)?.status ?? UNKNOWN_REFUSAL_STATUS,
      problem: {
        code: refusal.code,
        detail: `The withdrawal would be refused (${refusal.code}): ${refusal.detail}`,
      },
    })
  );
}
