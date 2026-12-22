/**
 * Single source of truth for every error `code` the CLI emits.
 *
 * Both `toCliError` (the SDK-error mapper) and `kash explain <code>`
 * read from this catalog so an AI agent that hits a `RATE_LIMITED`
 * error and asks `kash explain RATE_LIMITED --json` gets the same
 * `recoverable`, `docsUrl`, and `actions` it would have seen on the
 * error envelope.
 *
 * Adding a new code: append an entry. Removing one: major bump.
 * Renaming a field: major bump.
 *
 * Runtime-only data (the server's `retryAfterMs`, the specific
 * `requestId`, an extra `wait_and_retry` action computed from the
 * Retry-After header) is layered on top by `toCliError` — the
 * catalog is for static metadata only.
 */

import type { CliErrorAction } from './errors.js';

/** Where the API's own error codes are documented, one page per code. */
export const API_ERROR_DOCS_URL_BASE = 'https://docs.kash.bot/developer-docs/api-errors';

export type ErrorCatalogEntry = {
  /** Stable machine-readable code. */
  readonly code: string;
  /** One-sentence summary in plain English. */
  readonly summary: string;
  /** Longer explanation suitable for human troubleshooting. */
  readonly description: string;
  /** Whether retrying the original request might succeed. */
  readonly recoverable: boolean;
  /** Stable docs URL, when one exists. */
  readonly docsUrl?: string;
  /**
   * Concrete recovery steps the agent can take. These are the
   * *static* actions for this code; runtime-only actions (e.g. a
   * `wait_and_retry` derived from the server's Retry-After header)
   * are appended by `toCliError`.
   */
  readonly actions: readonly CliErrorAction[];
};

/**
 * The last-resort catalog entry, bound to a name rather than reached through
 * the code map.
 *
 * `lookupErrorCodeWithFallback` used to end `CATALOG_BY_CODE.get('UNEXPECTED')!`
 * on the strength of a comment — "The UNEXPECTED entry is always present; safe
 * to assert." True, and the wrong thing to depend on: the assertion is what
 * stops the compiler noticing if this entry is ever renamed or removed, and the
 * function has no test. Its only caller is the CLI's error envelope, so the
 * `undefined` would be read as an `ErrorCatalogEntry` on the exact path that
 * exists to handle errors nobody recognised — a crash while already failing.
 *
 * Naming it costs nothing and makes the guarantee structural: the catalog
 * spreads this same object, so the two cannot disagree.
 */
const UNEXPECTED_ENTRY: ErrorCatalogEntry = {
  code: 'UNEXPECTED',
  summary: 'An unrecognised error escaped the SDK or the CLI.',
  description:
    "This means the CLI's error mapper didn't recognise the underlying failure — the most likely cause is an SDK or runtime issue. File an issue with the message, the command, and the runtime info from `kash version --json`.",
  recoverable: false,
  docsUrl: 'https://github.com/KashDAO/cli/issues',
  actions: [
    {
      type: 'run_command',
      command: 'kash version --json',
      description: 'Capture runtime info to attach to the bug report.',
    },
  ],
};

export const ERROR_CATALOG: readonly ErrorCatalogEntry[] = [
  {
    code: 'AUTH_REQUIRED',
    summary: 'No API key was provided, or the key is invalid / expired / revoked.',
    description:
      'The Kash public API requires a kash_live_… or kash_test_… key on every authenticated route. First-time users should run `kash setup` (interactive wizard). Existing users can `kash auth set-key`, set KASH_API_KEY, or pass --profile to switch to a stored profile.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/cli/auth',
    actions: [
      {
        type: 'run_command',
        command: 'kash setup',
        description: 'First-run wizard — issues a key, configures profile, validates it.',
      },
      {
        type: 'run_command',
        command: 'kash auth set-key',
        description:
          'Store an API key for the active profile (paste interactively or pipe via stdin).',
      },
      {
        type: 'set_env',
        variable: 'KASH_API_KEY',
        description: 'Provide the key via environment variable.',
      },
      {
        type: 'open_url',
        url: 'https://app.kash.bot',
        description:
          'Create an API key under Settings → API Keys in the Kash app (`Live` for production, `Test` for staging).',
      },
    ],
  },
  {
    code: 'INSUFFICIENT_SCOPE',
    summary: 'The API key is valid but lacks the scope this command requires.',
    description:
      "Authentication succeeded but the key's scope (read-only / trade / admin) doesn't cover the route. Make a key that has the scope.",
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/rest-api/authentication',
    actions: [
      {
        type: 'open_url',
        url: 'https://app.kash.bot',
        description:
          'Make a key that has the scope under Settings → API Keys in the Kash app. The app does not offer withdrawals:write.',
      },
      {
        type: 'run_command',
        command: 'kash keys create --name <name> --scopes <scopes>',
        description:
          'For an agent account: make a key that has the scope. withdrawals:write is only on keys made this way.',
        template: true,
      },
    ],
  },
  {
    code: 'FORBIDDEN',
    summary: "The API refused the request for a reason other than the key's scope.",
    description:
      "Kash answered 403 for a reason another key will not fix: the location the request came from, the key's IP allowlist, a suspended account, or a feature not yet open to the account. The envelope's `apiCode` names the API's reason and `suggestion` says what to do. `kash explain <apiCode>` prints the API's page for that code. Retrying the same request does not help until its cause changes.",
    recoverable: false,
    actions: [
      {
        type: 'run_command',
        command: 'kash explain <apiCode>',
        description:
          "Read the API's page for the refusal. Substitute <apiCode> with the envelope's `apiCode`.",
        template: true,
      },
    ],
  },
  {
    code: 'RATE_LIMITED',
    summary: 'You have exceeded the per-key rate limit for this tier.',
    description:
      'Slow down. The error envelope carries `retryAfterMs`; honor it via `kash --max-retries` or back off in your application.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/rest-api/rate-limits',
    actions: [
      {
        type: 'open_url',
        url: 'https://docs.kash.bot/developer-docs/rest-api/rate-limits',
        description: 'Read the limits and how they reset.',
      },
    ],
  },
  {
    code: 'NOT_FOUND',
    summary: 'The requested resource (market, trade, position) does not exist.',
    description:
      'Markets and trades are identified by UUID. Confirm the id is correct (especially after copy-paste truncation) and that the resource is visible to the active key.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/rest-api/errors',
    actions: [],
  },
  {
    code: 'CONFLICT',
    summary: 'A conflicting request is already in flight or the resource state changed.',
    description:
      'Common cases: you sent a duplicate Idempotency-Key, the trade is awaiting high-value confirmation, or the market closed between fetch and trade. Inspect the resource before retrying.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/rest-api/errors',
    actions: [
      {
        type: 'run_command',
        command: 'kash trade status <id>',
        description: 'Inspect the conflicting trade resource. Substitute <id> with the trade UUID.',
        template: true,
      },
    ],
  },
  {
    code: 'SUBMIT_BLOCKED',
    summary: 'The market request cannot be submitted yet: something blocks it.',
    description:
      'The quote listed at least one blocker (a cover still being made, a seed below the minimum, a balance that does not cover the fee, a price that changed since the quote, a draft that needs another turn), or the API refused the submit with MARKET_REQUEST_SUBMIT_BLOCKED. Nothing was submitted and nothing was charged. The message lists each blocker; fix it, or wait for one marked retryable, then quote again.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/rest-api/errors',
    actions: [
      {
        type: 'run_command',
        command: 'kash requests quote <requestId>',
        description:
          'Read the current price and blockers. Substitute <requestId> with the market request UUID.',
        template: true,
      },
    ],
  },
  {
    code: 'OUTCOME_UNKNOWN',
    summary: 'A request that moves money was sent, and whether it was carried out is not known.',
    description:
      'The answer was lost, cut short, unreadable or a server error, or a later attempt was refused after one of those. The money may have moved. Do not send a new request: look with the read-only command in `actions`, or run the second one, which repeats the same request with the same key (and, for a trade, the same client request id) and never moves the money twice. The envelope names both ids. Exit status 3.',
    recoverable: false,
    actions: [],
  },
  {
    code: 'ACCEPTED_NOT_FINISHED',
    summary: 'A request that moves money was accepted, and the wait for it ended before it did.',
    description:
      'The withdrawal or trade exists and goes on without this command. Do not send it again: follow it with the command in `actions`. Exit status 4.',
    recoverable: false,
    actions: [],
  },
  {
    code: 'INCOMPLETE_RESPONSE',
    summary: "The API's answer could not be read, or was missing something it always carries.",
    description:
      'The API answered with a body that was cut short or not in the expected shape, or without a part it always sends, for example a market request quote that is not submittable but names no blocker. Asking again usually gets a complete answer; if it keeps happening, report it with the request id.',
    recoverable: true,
    actions: [
      {
        type: 'wait_and_retry',
        delayMs: 5_000,
        description: 'Wait 5s, then ask again.',
      },
    ],
  },
  {
    code: 'INVALID_INPUT',
    summary: 'The request body or arguments failed validation.',
    description:
      'Check the field names and types against `kash <command> --help` or `kash schema <command>`. USDC amounts are decimal strings with up to 6 fractional digits.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/cli/overview',
    actions: [
      {
        type: 'run_command',
        command: 'kash <command> --help',
        description:
          'Inspect the command signature. Substitute <command> with the failing path (e.g. `trade buy`, `markets list`).',
        template: true,
      },
      {
        type: 'run_command',
        command: 'kash schema <command>',
        description:
          'Get the JSON Schema for the command inputs. Substitute <command> with the failing path.',
        template: true,
      },
    ],
  },
  {
    code: 'MAINTENANCE',
    summary: 'Trading is temporarily paused.',
    description:
      'Trading through the API is temporarily paused, typically during an incident or planned maintenance. Read state is unaffected. Honor the `retryAfterMs` and retry once the window closes.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/api-errors/API_TRADE_PROCESSING_HALTED',
    actions: [
      {
        type: 'wait_and_retry',
        delayMs: 30_000,
        description: 'Wait 30s then retry. Surface the requestId if the failure persists.',
      },
    ],
  },
  {
    code: 'TIMEOUT',
    summary: 'The request exceeded the SDK timeout (default 30s).',
    description:
      'Either the server is slow or the network path is degraded. Retry, or pass --timeout-ms to raise the cap. Repeated timeouts are worth investigating against the status page.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/cli/overview',
    actions: [
      {
        type: 'run_command',
        command: 'kash --timeout-ms 60000 <same command>',
        description:
          'Re-run with a longer timeout. Substitute <same command> with the original invocation tail.',
        template: true,
      },
    ],
  },
  {
    code: 'NETWORK',
    summary: 'A transport-layer failure (DNS, TLS, a dropped connection): no answer came back.',
    description:
      'No usable response was received. A request that writes may still have been carried out if the connection dropped after it was sent. Check connectivity to api.kash.bot. The CLI retries network errors automatically; this means retries were exhausted.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/cli/overview',
    actions: [],
  },
  {
    code: 'ABORTED',
    summary: 'The request was cancelled by the caller before it completed.',
    description:
      'An AbortSignal you passed (or the spinner you cancelled) fired while the request was in flight. The server may or may not have processed the request — if it did, the side effect already landed. Repeat a write only with the same Idempotency-Key, and a trade only with the same client request id.',
    recoverable: false,
    docsUrl: 'https://docs.kash.bot/developer-docs/cli/overview',
    actions: [],
  },
  {
    code: 'SERVER_ERROR',
    summary: 'The API returned a 5xx response after retries.',
    description:
      'A request that only reads can be tried again. A write may have been carried out before the error, so check first, or repeat it with the same Idempotency-Key (a trade: the same client request id). If the issue persists, file a bug at https://github.com/KashDAO/cli/issues with the requestId on the error envelope.',
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/api-errors/DEPENDENCY_UNAVAILABLE',
    actions: [
      {
        type: 'wait_and_retry',
        delayMs: 5_000,
        description: 'Wait 5s and retry. The CLI may have already exhausted its retry budget.',
      },
    ],
  },
  {
    code: 'CONFIGURATION',
    summary: 'The CLI configuration file or environment is invalid.',
    description:
      "The on-disk ~/.kash/config.json failed to parse, an env var (KASH_API_VERSION) doesn't match its expected shape, or a per-invocation flag (--max-retries, --timeout-ms, --base-url) was rejected by the SDK. Run `kash config show` to inspect what loaded.",
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/cli/config',
    actions: [
      {
        type: 'run_command',
        command: 'kash config show',
        description: 'Inspect the loaded configuration and its sources.',
      },
    ],
  },
  UNEXPECTED_ENTRY,
  {
    code: 'NOOP',
    summary: 'No-op exit (Commander emitted output and asked us to stop).',
    description:
      "Commander's help/version paths don't represent a failure — it printed `--help` or `--version` output and signalled the CLI to exit cleanly. This code surfaces in JSON-output contexts so consumers know the run completed without doing real work; the human path exits 0 with no error envelope.",
    recoverable: true,
    docsUrl: 'https://docs.kash.bot/developer-docs/cli/overview',
    actions: [],
  },
];

const CATALOG_BY_CODE = new Map<string, ErrorCatalogEntry>(
  ERROR_CATALOG.map((entry) => [entry.code, entry])
);

export function lookupErrorCode(code: string): ErrorCatalogEntry | undefined {
  return CATALOG_BY_CODE.get(code);
}

/**
 * Resolve the catalog entry for a code, falling back to the
 * `UNEXPECTED` entry when the code isn't recognised.
 *
 * The fallback exists so opaque SDK codes (e.g. a new `KashError`
 * subclass that hasn't been mapped CLI-side yet) still produce a
 * usable `kash explain <code>` response — the agent learns "we don't
 * recognise this code, file an issue" instead of "Unknown error
 * code", which would be a dead end.
 */
export function lookupErrorCodeWithFallback(code: string): ErrorCatalogEntry {
  return CATALOG_BY_CODE.get(code) ?? UNEXPECTED_ENTRY;
}

/** Set of every catalog code, exposed for invariant tests. */
export const ERROR_CODES: ReadonlySet<string> = new Set(ERROR_CATALOG.map((e) => e.code));
