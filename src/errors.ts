/**
 * CLI error hierarchy + SDK-error mapper.
 *
 * The CliError shape is **the contract** between this CLI and any
 * agent or script that consumes it. The fields below are SemVer-stable
 * — additions are minor bumps, removals/renames are major bumps.
 *
 * Exit code convention:
 *   0  — success
 *   1  — generic error (validation, server, network, etc.)
 *   2  — auth failure (missing/invalid API key, missing scope, or any
 *        other 403 refusal: `FORBIDDEN`)
 *   3  — a request that moves money was sent and its outcome is not known
 *   4  — a request that moves money was accepted, and the wait for it ended
 *        before it did
 *
 * 3 and 4 are not failures to retry: re-running the command as it stands
 * could move the money twice (see `utils/money-request.ts`).
 *
 * Mapping a `KashRateLimitError` to exit 1 is deliberate: a rate-limit
 * is recoverable, but the CLI should still fail loudly so scripts
 * don't silently move on. The `recoverable` boolean and `retryAfterMs`
 * field tell agents how to handle it.
 *
 * The `actions` array is the agent-friendly recovery path. Each entry
 * is one of a small, well-defined set of variants — agents can branch
 * on `actions[0].type` without parsing prose.
 *
 * **Catalog as source of truth.** Static fields (`recoverable`,
 * `docsUrl`, base `actions`) are read from
 * `error-catalog.ts#ERROR_CATALOG` based on the error's `code`, so
 * `kash explain RATE_LIMITED` always shows the same metadata as the
 * envelope on a real `RATE_LIMITED` failure. The `toCliError` mapper
 * adds runtime-only data (`retryAfterMs` from the server's
 * `Retry-After`, an extra `wait_and_retry` action derived from it).
 * Callers can override any field explicitly, but the default path
 * pulls from the catalog so drift is structurally impossible.
 */

import {
  KashAbortedError,
  KashAuthenticationError,
  KashAuthorizationError,
  KashConfigurationError as SdkKashConfigurationError,
  KashConflictError,
  KashError,
  KashMaintenanceError,
  KashNetworkError,
  KashNotFoundError,
  KashRateLimitError,
  KashServerError,
  KashTimeoutError,
  KashValidationError,
} from '@kashdao/sdk';

import { API_ERROR_DOCS_URL_BASE, lookupErrorCodeWithFallback } from './error-catalog.js';
import { RELEASED_API_CODES } from './released-api-codes.js';
import { nextCommand } from './utils/next-command.js';

/** The API's codes for an id that was used before, for something else. */
const ID_CONFLICTS: ReadonlySet<string> = new Set([
  'CLIENT_REQUEST_ID_CONFLICT',
  'IDEMPOTENCY_KEY_CONFLICT',
]);

/** Exit codes used by the CLI. */
export const EXIT_CODES = {
  OK: 0,
  GENERIC: 1,
  AUTH: 2,
  OUTCOME_UNKNOWN: 3,
  ACCEPTED_NOT_FINISHED: 4,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

/**
 * Machine-readable next-step hint. Agents inspect `type` and act
 * without parsing the human-prose `suggestion`. Adding new variants
 * is a minor bump (agents that don't recognise them ignore them);
 * removing or renaming is a major bump.
 *
 * **Templates.** A `run_command` action MAY carry `template: true` to
 * signal that `command` contains `<placeholder>` substrings that the
 * agent must substitute (or skip) before executing. Templates exist
 * because the static error catalog can't always know the concrete
 * command id / trade id / market id at the point the catalog is
 * authored — they're carved at runtime when the SDK error is mapped.
 * Agents that auto-execute `run_command` actions MUST honour the
 * `template` flag: substitute, prompt, or skip. Treating templated
 * commands as concrete will literally shell `kash trade status <id>`
 * (with the angle brackets) and fail.
 */
export type CliErrorAction =
  | {
      readonly type: 'run_command';
      readonly command: string;
      readonly description: string;
      /**
       * `true` when `command` contains `<placeholder>` tokens the
       * caller must substitute. Absent or `false` means the command
       * is concrete and safe to auto-execute. Agents that lack
       * substitution support should skip templated commands and fall
       * back to the catalog's `description` / `suggestion`.
       */
      readonly template?: boolean;
    }
  | { readonly type: 'set_env'; readonly variable: string; readonly description: string }
  | { readonly type: 'wait_and_retry'; readonly delayMs: number; readonly description: string }
  | { readonly type: 'open_url'; readonly url: string; readonly description: string }
  | { readonly type: 'check_input'; readonly field: string; readonly description: string };

export type CliErrorOptions = {
  readonly code: string;
  readonly suggestion?: string | undefined;
  readonly exitCode?: ExitCode;
  readonly requestId?: string | undefined;
  /**
   * The API's own problem `code` (e.g. `WITHDRAWALS_HELD`). Omit it to take
   * the one `cause` carries ({@link apiCodeOf}).
   */
  readonly apiCode?: string | undefined;
  /** The key the failed write was sent with. Omit it to take the one `cause` carries. */
  readonly idempotencyKey?: string | undefined;
  /** The `clientRequestId` the failed trade was sent with. Omit it to take the one `cause` carries. */
  readonly clientRequestId?: string | undefined;
  /**
   * Override the catalog's `recoverable`. If omitted the catalog's
   * value is used; if the code isn't in the catalog, defaults to
   * `false` via the UNEXPECTED fallback.
   */
  readonly recoverable?: boolean;
  /** Suggested delay before retrying. No catalog default. */
  readonly retryAfterMs?: number | undefined;
  /** Override the catalog's `docsUrl`. */
  readonly docsUrl?: string | undefined;
  /**
   * Additional `actions` to append to the catalog's static set. Use
   * this for runtime-derived hints (e.g. a `wait_and_retry` with the
   * server's exact Retry-After). Pass `actionsOverride` to replace
   * the catalog set entirely.
   */
  readonly actions?: readonly CliErrorAction[];
  /**
   * Replace the catalog's `actions` entirely (instead of appending
   * via `actions`). Use sparingly — the catalog is the source of
   * truth for static actions.
   */
  readonly actionsOverride?: readonly CliErrorAction[];
  readonly cause?: unknown;
};

export class CliError extends Error {
  readonly code: string;
  readonly suggestion: string | undefined;
  readonly exitCode: ExitCode;
  readonly requestId: string | undefined;
  /**
   * The API's own problem `code` when the failure is an API answer, so an
   * agent can tell `WITHDRAWALS_HELD` from `DAILY_LIMIT_EXCEEDED` where both
   * map to `CONFLICT`. `undefined` for a failure the API did not answer
   * (transport, SDK or CLI input).
   */
  readonly apiCode: string | undefined;
  /** The key a failed write was sent with: repeating it with this key is the same request. */
  readonly idempotencyKey: string | undefined;
  /** The `clientRequestId` a failed trade was sent with: with this id it is placed once. */
  readonly clientRequestId: string | undefined;
  /** True iff a sensible retry/recovery path exists. */
  readonly recoverable: boolean;
  /** Suggested delay before retrying (rate limit, server error). */
  readonly retryAfterMs: number | undefined;
  /** Stable docs URL agents can fetch for richer context. */
  readonly docsUrl: string | undefined;
  /** Machine-readable next-step hints. Empty array if none. */
  readonly actions: readonly CliErrorAction[];
  override readonly cause: unknown;

  constructor(message: string, options: CliErrorOptions) {
    super(message);
    this.name = 'CliError';
    const catalogEntry = lookupErrorCodeWithFallback(options.code);
    this.code = options.code;
    this.suggestion = options.suggestion;
    this.exitCode = options.exitCode ?? EXIT_CODES.GENERIC;
    this.requestId = options.requestId;
    this.apiCode = options.apiCode ?? apiCodeOf(options.cause);
    const sent = options.cause instanceof KashError ? options.cause : undefined;
    this.idempotencyKey = options.idempotencyKey ?? sent?.idempotencyKey;
    this.clientRequestId = options.clientRequestId ?? sent?.clientRequestId;
    this.recoverable = options.recoverable ?? catalogEntry.recoverable;
    this.retryAfterMs = options.retryAfterMs;
    this.docsUrl = options.docsUrl ?? catalogEntry.docsUrl;
    if (options.actionsOverride !== undefined) {
      this.actions = options.actionsOverride;
    } else {
      // Caller-provided actions first (they're contextually specific:
      // a `wait_and_retry` derived from the server's actual
      // Retry-After, or a `check_input` naming a concrete bad field),
      // catalog actions second (generic fallbacks). Agents act on the
      // first applicable hint, so the more specific one needs to win.
      this.actions = [...(options.actions ?? []), ...catalogEntry.actions.map(forThisRun)];
    }
    this.cause = options.cause;
    Error.captureStackTrace?.(this, this.constructor);
  }

  /** This error with some of its fields, or its message, replaced. */
  with({
    message = this.message,
    ...changes
  }: Partial<CliErrorOptions> & { readonly message?: string }): CliError {
    return new CliError(message, {
      code: this.code,
      suggestion: this.suggestion,
      exitCode: this.exitCode,
      requestId: this.requestId,
      apiCode: this.apiCode,
      idempotencyKey: this.idempotencyKey,
      clientRequestId: this.clientRequestId,
      recoverable: this.recoverable,
      retryAfterMs: this.retryAfterMs,
      docsUrl: this.docsUrl,
      actionsOverride: this.actions,
      cause: this.cause,
      ...changes,
    });
  }

  /**
   * Render the error as the stable JSON envelope agents pin to. Kept
   * as a method so the index.ts emitError can serialise consistently
   * regardless of caller.
   */
  toEnvelope(): Record<string, unknown> {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        recoverable: this.recoverable,
        ...(this.suggestion === undefined ? {} : { suggestion: this.suggestion }),
        ...(this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs }),
        ...(this.docsUrl === undefined ? {} : { docsUrl: this.docsUrl }),
        ...(this.requestId === undefined ? {} : { requestId: this.requestId }),
        ...(this.apiCode === undefined ? {} : { apiCode: this.apiCode }),
        ...(this.idempotencyKey === undefined ? {} : { idempotencyKey: this.idempotencyKey }),
        ...(this.clientRequestId === undefined ? {} : { clientRequestId: this.clientRequestId }),
        actions: this.actions,
      },
    };
  }
}

export class CliValidationError extends CliError {
  constructor(message: string, suggestion?: string, field?: string) {
    super(message, {
      code: 'INVALID_INPUT',
      ...(suggestion === undefined ? {} : { suggestion }),
      ...(field === undefined
        ? {}
        : {
            actions: [
              {
                type: 'check_input' as const,
                field,
                description: `Verify the value of "${field}".`,
              },
            ],
          }),
    });
    this.name = 'CliValidationError';
  }
}

export class CliConfigurationError extends CliError {
  constructor(message: string, suggestion?: string) {
    super(message, {
      code: 'CONFIGURATION',
      ...(suggestion === undefined ? {} : { suggestion }),
    });
    this.name = 'CliConfigurationError';
  }
}

/**
 * The API's problem `code` carried by `cause`: the `code` of a `KashError`
 * made from an HTTP response (`statusCode` set), or the `apiCode` of a
 * `CliError` that wraps one. `undefined` for the SDK's own codes (`SDK_*`,
 * which a response can also carry: a body that is not JSON, say) and for
 * anything else.
 */
export function apiCodeOf(cause: unknown): string | undefined {
  if (cause instanceof CliError) return cause.apiCode;
  if (!(cause instanceof KashError) || cause.statusCode === undefined) return undefined;
  return cause.code.startsWith('SDK_') ? undefined : cause.code;
}

/** A catalog action as this run would run it. The catalog, and `kash explain`, name the bare command. */
function forThisRun(action: CliErrorAction): CliErrorAction {
  return action.type === 'run_command'
    ? { ...action, command: nextCommand(action.command.replace(/^kash /u, '')) }
    : action;
}

/** What to do when there is no usable key. */
export function firstKeyAdvice(): string {
  return `First-time setup: run \`${nextCommand('setup')}\` (interactive wizard). Otherwise: \`${nextCommand('auth set-key')}\` or set KASH_API_KEY.`;
}

/** The message of a caught value, for a line that reports it: an `Error`'s message, anything else as text. */
export function causeMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Translate any `unknown` error coming out of the SDK or the CLI
 * itself into a `CliError`. Pass-through for existing `CliError`
 * instances so callers can re-throw without re-wrapping.
 *
 * Each branch only sets runtime fields (suggestion, requestId,
 * retryAfterMs, runtime-derived actions). Static fields like
 * `recoverable`, `docsUrl`, and base `actions` come from the catalog
 * via the CliError constructor.
 */
export function toCliError(err: unknown): CliError {
  if (err instanceof CliError) {
    return err;
  }
  // Commander-thrown errors (we call `program.exitOverride()` so
  // unknown commands / unknown options surface here instead of
  // exiting via process.exit). Help and version short-circuits also
  // come through — they're not errors and exit cleanly.
  const commander = mapCommanderError(err);
  if (commander) return commander;
  if (KashError.isKashError(err)) {
    if (err.outcomeUnknown) return unansweredWriteError(err);
    if (err.statusCode !== undefined && err.statusCode >= 200 && err.statusCode < 300) {
      return new CliError(err.message, {
        code: 'INCOMPLETE_RESPONSE',
        suggestion: `The API answered, and this version of the CLI could not read the answer. Try again, and check for a newer version with \`${nextCommand('version')}\`.`,
        requestId: err.requestId,
        cause: err,
      });
    }
  }
  if (err instanceof KashAuthenticationError) {
    return new CliError(err.message, {
      code: 'AUTH_REQUIRED',
      exitCode: EXIT_CODES.AUTH,
      suggestion: firstKeyAdvice(),
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof KashAuthorizationError) {
    return forbiddenError(err);
  }
  if (err instanceof KashRateLimitError) {
    const retrySec = err.retryAfterSeconds;
    const retryAfterMs = retrySec === undefined ? undefined : retrySec * 1000;
    const suggestion =
      retrySec !== undefined
        ? `Retry in ${String(retrySec)}s, and slow down if it keeps happening.`
        : 'Slow down, then try again.';
    return new CliError(err.message, {
      code: 'RATE_LIMITED',
      suggestion,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(retryAfterMs === undefined
        ? {}
        : {
            actions: [
              {
                type: 'wait_and_retry' as const,
                delayMs: retryAfterMs,
                description: `Wait ${String(retrySec)}s then re-run the same command.`,
              },
            ],
          }),
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof KashNotFoundError) {
    return new CliError(err.message, {
      code: 'NOT_FOUND',
      suggestion: 'Double-check the resource id (markets and trades use UUIDs).',
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof KashConflictError) {
    return new CliError(err.message, {
      code: 'CONFLICT',
      suggestion: ID_CONFLICTS.has(err.code)
        ? 'This id already names another order or request, with different details. To repeat that one, run its command exactly as it was. For a new one, use a new id.'
        : `A conflicting request is already in flight or the resource state changed underneath you. Inspect the trade with \`${nextCommand('trade status <id>')}\` before retrying.`,
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof KashValidationError) {
    return new CliError(err.message, {
      code: 'INVALID_INPUT',
      suggestion: 'Verify the request shape matches `kash <command> --help`.',
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof KashMaintenanceError) {
    const retrySec = err.retryAfterSeconds;
    const retryAfterMs = retrySec === undefined ? undefined : retrySec * 1000;
    return new CliError(err.message, {
      code: 'MAINTENANCE',
      suggestion:
        'Trading is temporarily paused (an incident or planned maintenance). Honor `retryAfterMs` and retry once the window closes.',
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(retryAfterMs === undefined
        ? {}
        : {
            actions: [
              {
                type: 'wait_and_retry' as const,
                delayMs: retryAfterMs,
                description: `Wait ${String(retrySec)}s before retrying.`,
              },
            ],
          }),
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof KashTimeoutError) {
    return new CliError(err.message, {
      code: 'TIMEOUT',
      suggestion:
        'No answer came within the configured timeout. Try again, or pass --timeout-ms to raise the cap.',
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof KashNetworkError) {
    // Inspect the underlying cause for DNS-resolution failures so we
    // can route the user to the right recovery action — remind them that
    // the key prefix picks the host (live → production, test → staging)
    // rather than emitting a generic "check connectivity" line.
    const causeStr = `${String(err.message ?? '')} ${String((err.cause as Error)?.message ?? '')}`;
    const isDnsError =
      causeStr.includes('ENOTFOUND') ||
      causeStr.includes('getaddrinfo') ||
      causeStr.includes('EAI_AGAIN') ||
      causeStr.includes('Could not resolve');
    const suggestion = isDnsError
      ? 'The configured API host did not resolve in DNS. ' +
        'A `kash_live_*` key auto-routes to production ' +
        '(`https://api.kash.bot/v1`); a `kash_test_*` key auto-routes to ' +
        'staging (`https://api-staging.kash.bot/v1`). ' +
        'For a custom host, pass `--base-url <url>` or set `KASH_BASE_URL`. ' +
        'Check your network/DNS and retry.'
      : 'No answer came from the API. Check network connectivity and try again.';
    return new CliError(err.message, {
      code: 'NETWORK',
      suggestion,
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof KashAbortedError) {
    return new CliError(err.message, {
      code: 'ABORTED',
      suggestion: 'The request was cancelled before it completed.',
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof KashServerError) {
    return new CliError(err.message, {
      code: 'SERVER_ERROR',
      suggestion:
        'The API returned a 5xx after retries. Try again shortly; if the failure persists, file a bug at https://github.com/KashDAO/cli/issues with the requestId.',
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof SdkKashConfigurationError) {
    // Surface the first Zod issue's path as a check_input action so
    // an agent can localise the broken field without parsing prose.
    const firstIssue = err.issues[0];
    const fieldPath = firstIssue?.path.join('.') ?? '';
    return new CliError(err.message, {
      code: 'CONFIGURATION',
      suggestion:
        firstIssue !== undefined
          ? `SDK rejected ${fieldPath || '(root)'}: ${firstIssue.message}`
          : 'The SDK rejected the configuration provided to the client.',
      ...(fieldPath
        ? {
            actions: [
              {
                type: 'check_input' as const,
                field: fieldPath,
                description: `Fix the value of "${fieldPath}" and re-run.`,
              },
            ],
          }
        : {}),
      cause: err,
    });
  }
  if (err instanceof KashError) {
    // Any KashError subclass we haven't enumerated above. Falls back
    // to the catalog's UNEXPECTED entry for `recoverable`/`docsUrl`
    // (so `kash explain` always returns *something*) but preserves
    // the SDK's `isRetryable` value.
    return new CliError(err.message, {
      code: 'UNEXPECTED',
      recoverable: err.isRetryable,
      ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      cause: err,
    });
  }
  if (err instanceof Error) {
    return new CliError(err.message, { code: 'UNEXPECTED', cause: err });
  }
  return new CliError(String(err), { code: 'UNEXPECTED', cause: err });
}

/**
 * A write that got no usable answer and may have been carried out. It keeps
 * the code of what went wrong, and never says that nothing was sent or that a
 * plain re-run is safe. The commands that move money say more
 * (`utils/money-request.ts`).
 */
function unansweredWriteError(err: KashError): CliError {
  const code =
    err instanceof KashTimeoutError
      ? 'TIMEOUT'
      : err instanceof KashAbortedError
        ? 'ABORTED'
        : err instanceof KashNetworkError
          ? 'NETWORK'
          : err instanceof KashServerError || err instanceof KashMaintenanceError
            ? 'SERVER_ERROR'
            : 'INCOMPLETE_RESPONSE';
  const wait = err.retryAfterSeconds;
  return new CliError(err.message, {
    code,
    suggestion:
      'The request may have been carried out. Check before you send it again; where the command takes --idempotency-key, the same key repeats the same request.',
    ...(wait === undefined ? {} : { retryAfterMs: wait * 1000 }),
    requestId: err.requestId,
    cause: err,
  });
}

/**
 * What to do about each `403` that is not a missing scope, in the words of
 * its `docs/api-errors/<CODE>.md` page. A code not listed here gets advice
 * built from the server's message.
 */
const FORBIDDEN_ADVICE: ReadonlyMap<string, string> = new Map(
  Object.entries({
    LOCATION_REFUSED:
      'The API refuses requests from this location, judged from where the request comes from. Retrying from the same location will not help. A request that is not refused does not mean that the person or company may use Kash. Only the Terms of Use say that: https://kash.bot/terms-of-use',
    SIGNUP_LOCATION_REFUSED:
      'Kash cannot create an account from the location this request came from. Retrying from the same location will not help. A sign-up that is not refused does not mean that the person or company may use Kash. Only the Terms of Use say that: https://kash.bot/terms-of-use',
    IP_NOT_ALLOWED:
      "The key has an IP allowlist and this request came from an address that is not on it. Send it from an allowed address, or ask support@kash.bot to change the key's allowlist: only Kash can.",
    EDGE_AUTHENTICATION_REQUIRED:
      'The request did not reach Kash through its edge network. Send it to the API host documented for your environment (--base-url or KASH_BASE_URL), not to another address of the API. Retrying the same way will not help.',
    ACCOUNT_API_SUSPENDED:
      "Kash has suspended this account's API access. Do not retry: contact support@kash.bot with the sign-up id or the account's user id.",
    WITHDRAWAL_EARLY_ACCESS_REQUIRED:
      'This account may not withdraw through the API yet, or not to this network. Withdraw in the Kash app for now, or to a Solana address if the account may withdraw through the API. Do not retry the same request.',
    PARTNER_KEY_REQUIRES_IP_ALLOWLIST:
      'In production a partner key works only as a live (kash_live_) key with a specific IP allowlist: IPv4 ranges of /16 or narrower, IPv6 of /48 or narrower. Ask support@kash.bot to set it: only Kash can. Then send the request again. Retrying without changing the key will not help.',
  })
);

/**
 * Map a `403`. Only a missing scope is fixed by another key: the API's
 * `INSUFFICIENT_SCOPE` (also what the SDK names a `403` with no code), or a
 * refusal that names no API code at all. Every other refusal (the caller's
 * location, an IP allowlist, a suspended account, a feature not yet open) is
 * `FORBIDDEN`, with the API's code in `apiCode` and advice for that code.
 * The advice table is a `Map` because the code comes from a response body:
 * an object lookup would answer `constructor` with a function.
 */
function forbiddenError(err: KashAuthorizationError): CliError {
  const requestId = err.requestId === undefined ? {} : { requestId: err.requestId };
  const apiCode = apiCodeOf(err);
  if (apiCode === undefined || apiCode === 'INSUFFICIENT_SCOPE') {
    return new CliError(err.message, {
      code: 'INSUFFICIENT_SCOPE',
      exitCode: EXIT_CODES.AUTH,
      suggestion: `The API key is valid but is missing the scope this command needs. Make a key that has it: for an agent account with \`${nextCommand('keys create --name <name> --scopes <scopes>')}\`, otherwise under Settings → API Keys at https://app.kash.bot, where withdrawals:write is not offered.`,
      ...requestId,
      cause: err,
    });
  }
  const serverMessage = err.message.replace(/[\s.]+$/, '');
  const page = apiCodePage(apiCode);
  const suggestion =
    FORBIDDEN_ADVICE.get(apiCode) ??
    `Kash refused the request (${apiCode}): ${serverMessage}. A key with more scopes will not help.${page.hint}`;
  return new CliError(err.message, {
    code: 'FORBIDDEN',
    exitCode: EXIT_CODES.AUTH,
    suggestion,
    ...requestId,
    ...page.options,
    cause: err,
  });
}

/**
 * Where to read about an API code: its docs page and `kash explain`. Nothing
 * for a code this version has no page for, because both would lead nowhere.
 * The code comes from a response body, and an agent may run the action as it
 * stands: only a code on the list is ever put in one.
 */
export function apiCodePage(apiCode: string): {
  readonly hint: string;
  readonly options: Pick<CliErrorOptions, 'docsUrl' | 'actionsOverride'>;
} {
  if (!RELEASED_API_CODES.has(apiCode)) return { hint: '', options: { actionsOverride: [] } };
  const command = nextCommand(['explain', apiCode]);
  return {
    hint: ` Run \`${command}\` for the cause and what to do.`,
    options: {
      docsUrl: `${API_ERROR_DOCS_URL_BASE}/${apiCode}`,
      actionsOverride: [
        {
          type: 'run_command' as const,
          command,
          description: `Read what ${apiCode} means and how to fix it.`,
        },
      ],
    },
  };
}

/**
 * Structural shape of Commander's `CommanderError`. Commander documents
 * `code` and `message` as stable public API and namespaces every code
 * with the `commander.` prefix (`commander.unknownCommand`,
 * `commander.help`, etc.).
 *
 * We type-guard against this shape rather than `instanceof CommanderError`
 * because importing the constructor here would force the Commander
 * module to load on the cold path even for invocations that never
 * touch it. Going through a structural check keeps the import lazy
 * AND keeps TypeScript safety at every use site.
 */
export type CommanderErrorLike = {
  readonly code: string;
  readonly message: string;
};

/**
 * Type guard — true iff `err` looks like a Commander-thrown error.
 * Commander always sets `code` to a string starting with `commander.`,
 * so the prefix check is the load-bearing test (filters out other
 * errors that happen to have a `code` field, e.g. `EACCES`).
 */
export function isCommanderError(err: unknown): err is CommanderErrorLike {
  if (!(err instanceof Error)) return false;
  const candidate = err as { code?: unknown; message?: unknown };
  return (
    typeof candidate.code === 'string' &&
    candidate.code.startsWith('commander.') &&
    typeof candidate.message === 'string'
  );
}

/**
 * Map a Commander-thrown error to either a clean exit (help/version)
 * or a structured `CliError` (unknown command, unknown option, missing
 * argument, etc.). Returns undefined for non-Commander errors so the
 * outer mapper can keep walking its switch.
 */
function mapCommanderError(err: unknown): CliError | undefined {
  if (!isCommanderError(err)) return undefined;
  const { code, message } = err;

  // `commander.help`, `commander.helpDisplayed`, `commander.version` —
  // user asked for `--help` or `--version`. Commander already wrote
  // the output; surfacing this as a real error would be wrong. Use
  // `EXIT_CODES.OK` and code `'NOOP'` so the top-level boundary in
  // `index.ts` exits cleanly and prints nothing extra.
  if (
    code === 'commander.help' ||
    code === 'commander.helpDisplayed' ||
    code === 'commander.version'
  ) {
    return new CliError('', {
      code: 'NOOP',
      exitCode: EXIT_CODES.OK,
      recoverable: false,
      cause: err,
    });
  }

  // Unknown command — the most common typo case. Commander appends
  // a "Did you mean X?" suggestion to the message; we extract it so
  // the structured envelope carries a `run_command` recovery action
  // an agent can execute directly.
  if (code === 'commander.unknownCommand') {
    const match = /Did you mean (\S+?)\??\)?$/m.exec(message);
    const suggested = match?.[1];
    const suggestion = suggested
      ? `Did you mean \`kash ${suggested}\`? Run \`kash --help\` for the full command tree.`
      : 'Run `kash --help` for the full command tree.';
    return new CliError(stripTrailingNewlines(message), {
      code: 'INVALID_INPUT',
      recoverable: true,
      suggestion,
      ...(suggested === undefined
        ? {}
        : {
            actions: [
              {
                type: 'run_command' as const,
                command: `kash ${suggested}`,
                description: 'Run the suggested command instead.',
              },
            ],
          }),
      cause: err,
    });
  }

  // Unknown option — adjacent typo case. Commander doesn't always
  // include a suggestion for options; fall back to a generic check.
  if (code === 'commander.unknownOption') {
    return new CliError(stripTrailingNewlines(message), {
      code: 'INVALID_INPUT',
      recoverable: true,
      suggestion:
        'Run `kash <command> --help` for the supported flags, or `kash docs --json` for the full surface.',
      cause: err,
    });
  }

  // Missing required argument / option — Commander surfaces these
  // before the action runs. Keep the original message (it names the
  // flag) and add a generic check_input action.
  if (
    code === 'commander.missingArgument' ||
    code === 'commander.missingMandatoryOptionValue' ||
    code === 'commander.optionMissingArgument'
  ) {
    return new CliError(stripTrailingNewlines(message), {
      code: 'INVALID_INPUT',
      recoverable: true,
      suggestion: 'Run the command with `--help` to see required arguments.',
      cause: err,
    });
  }

  // Anything else from Commander (excess arguments, invalid choice,
  // etc.) — generic mapping with the original message preserved.
  return new CliError(stripTrailingNewlines(message), {
    code: 'INVALID_INPUT',
    recoverable: true,
    cause: err,
  });
}

/** Trim trailing newlines so error messages don't render double-spaced. */
function stripTrailingNewlines(s: string): string {
  return s.replace(/\n+$/, '');
}
