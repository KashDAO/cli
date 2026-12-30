/**
 * Global option resolution.
 *
 * Commander 13 makes the root program's options available on every
 * subcommand via `cmd.optsWithGlobals()`. This helper centralises the
 * shape so command modules type their access to it once.
 *
 * The flags fall into three buckets:
 *
 *   1. **Output controls** — `--json`, `--quiet`, `--no-color`, `--debug`.
 *      Drive how output and traces are rendered.
 *   2. **Config selection** — `--profile`, `--config`, `--key-from`. Decide
 *      which credentials get loaded.
 *   3. **SDK overrides** — `--base-url`, `--max-retries`, `--timeout-ms`.
 *      Per-invocation overrides for the SDK config; useful for CI
 *      matrix builds and ad-hoc staging tests.
 *   4. **Acting account** — `--account`. The partner account a partner
 *      key acts for, sent as `Kash-Account` by the commands that act for
 *      an account (see {@link actsForAccount}).
 */

import { CliValidationError } from '../errors.js';

import { parseFieldsList } from './fields.js';
import { parseFilter, type FilterAst } from './filter.js';
import { parseKeySource, type KeySource } from './key-source.js';
import { isUuid } from './uuid.js';

import type { Command } from 'commander';

export type GlobalOptions = {
  /** `--json` — emit machine-readable JSON instead of human output. */
  readonly json: boolean;
  /** `--quiet` — suppress informational human-mode output. */
  readonly quiet: boolean;
  /** `--no-color` — disable ANSI escapes (also honors `NO_COLOR`). */
  readonly noColor: boolean;
  /** `--debug` — emit SDK lifecycle traces (request/response/retry/error) to stderr. */
  readonly debug: boolean;
  /** `--profile <name>` — pick a named profile from `~/.kash/config.json`. */
  readonly profile: string | undefined;
  /** `--config <path>` — explicit config file path; overrides default + env. */
  readonly configPath: string | undefined;
  /** `--key-from <source>` — the one key this invocation may send (`key-source.ts`). */
  readonly keyFrom: KeySource | undefined;
  /** `--base-url <url>` — override the API base URL for this invocation. */
  readonly baseUrl: string | undefined;
  /** `--max-retries <n>` — override SDK retry budget for this invocation. */
  readonly maxRetries: number | undefined;
  /** `--timeout-ms <n>` — override SDK request timeout for this invocation. */
  readonly timeoutMs: number | undefined;
  /**
   * `--api-version <date>` — pin against a public-API contract date.
   * The value is sent as `X-Kash-Api-Version` on every request. The
   * server runs a version-appropriate code path; sending an
   * unrecognised date returns `410 API_VERSION_UNSUPPORTED`. Omit
   * (`undefined`) → the profile's `apiVersion`, `KASH_API_VERSION`, or
   * the version the bundled `@kashdao/sdk` pins.
   */
  readonly apiVersion: string | undefined;
  /**
   * `--fields <list>` — gh-style projection on `--json` output. Parsed
   * into dot-segmented paths; `undefined` when the flag was not passed
   * (commands then emit the full payload).
   */
  readonly fields: ReadonlyArray<readonly string[]> | undefined;
  /**
   * `--filter <expr>` — boolean DSL applied before `--fields`
   * projection. Filters list/get-style payloads to entries matching
   * the predicate. `undefined` when the flag was not passed.
   */
  readonly filter: FilterAst | undefined;
  /**
   * `--account <id>` — the partner account (a UUID) a partner key acts
   * for, sent as `Kash-Account` on every request of a command that acts
   * for an account. Checked as a UUID here; `undefined` when not passed
   * (a user key always acts for its own user and must leave it unset).
   */
  readonly account: string | undefined;
};

type RawGlobalOptions = {
  json?: boolean;
  quiet?: boolean;
  // Commander stores `--no-color` as `{ color: false }` — the default for a
  // `--no-X` boolean is `true`, so the explicit `false` means "disabled."
  color?: boolean;
  debug?: boolean;
  profile?: string;
  config?: string;
  keyFrom?: string;
  baseUrl?: string;
  maxRetries?: string;
  timeoutMs?: string;
  apiVersion?: string;
  fields?: string;
  filter?: string;
  account?: string;
};

/**
 * Pull the globals from the active command. Falls back to defaults
 * for any flag the user did not pass. Validates numeric inputs with
 * structured errors (so an agent gets a `INVALID_INPUT` code, not a
 * cryptic NaN cascade).
 */
export function readGlobals(cmd: Command): GlobalOptions {
  const opts = cmd.optsWithGlobals<RawGlobalOptions>();
  return {
    json: opts.json === true,
    quiet: opts.quiet === true,
    noColor: opts.color === false,
    // `KASH_DEBUG=1` (or any truthy value) mirrors `--debug`. Common
    // case: CI matrix configs and parent processes that can't easily
    // edit the invocation. Explicit `--debug` always wins (a user can
    // force it on even when the env says off).
    debug: opts.debug === true || isTruthyEnv(process.env['KASH_DEBUG']),
    profile: opts.profile,
    configPath: opts.config,
    keyFrom: opts.keyFrom === undefined ? undefined : parseKeySource(opts.keyFrom),
    baseUrl: opts.baseUrl === undefined ? undefined : parseUrl(opts.baseUrl, 'base-url'),
    maxRetries:
      opts.maxRetries === undefined
        ? undefined
        : // Cap at 10 to match the SDK's `kashClientConfigSchema`
          // (`maxRetries: z.number().int().min(0).max(10)`). Bouncing
          // out-of-range values here gives the agent an `INVALID_INPUT`
          // with a clear field, instead of a cryptic SDK
          // `KashConfigurationError` after the client tries to construct.
          parseBoundedUnsigned(opts.maxRetries, 'max-retries', 0, 10),
    timeoutMs:
      opts.timeoutMs === undefined ? undefined : parsePositive(opts.timeoutMs, 'timeout-ms'),
    // `--api-version` is forwarded to the SDK as `apiVersion`. Format
    // validation (`YYYY-MM-DD`) is enforced by the SDK's
    // `kashClientConfigSchema`. We don't pre-validate here — letting
    // the SDK be the single source of truth keeps the format rule in
    // one place. A malformed value surfaces as
    // `KashConfigurationError` from client construction, which the
    // CLI's error mapper converts to a structured envelope.
    apiVersion: opts.apiVersion,
    fields: opts.fields === undefined ? undefined : parseFieldsList(opts.fields),
    filter: opts.filter === undefined ? undefined : parseFilter(opts.filter),
    account: opts.account === undefined ? undefined : parseAccount(opts.account),
  };
}

function parseAccount(raw: string): string {
  if (!isUuid(raw)) {
    throw new CliValidationError(
      '--account must be a partner account id (a UUID).',
      `Got "${raw}". Pass the accountId your partner key created, e.g. 3f2b8c1e-5d4a-4f6b-9c8d-7e6f5a4b3c2d.`,
      'account'
    );
  }
  return raw;
}

/**
 * The commands that act for one account: their routes accept
 * `Kash-Account`, so they forward `--account` to every SDK call they
 * make. Every other command refuses the flag rather than ignoring it,
 * so `kash markets list --account <id>` cannot read as scoped when it
 * is not.
 */
const ACCOUNT_SCOPED_COMMANDS = new WeakSet<Command>();

/** Mark a leaf command as acting for an account. Returns the command for chaining. */
export function actsForAccount<T extends Command>(cmd: T): T {
  ACCOUNT_SCOPED_COMMANDS.add(cmd);
  return cmd;
}

/**
 * Refuse `--account` on a command that does not act for an account.
 * Called from the root `preAction` hook with the command about to run.
 */
export function assertAccountApplies(actionCommand: Command, globals: GlobalOptions): void {
  if (globals.account === undefined || ACCOUNT_SCOPED_COMMANDS.has(actionCommand)) return;
  throw new CliValidationError(
    `--account does not apply to \`kash ${commandPath(actionCommand)}\`.`,
    'Only commands that act for an account take it: trade, portfolio, balance, redeem, trace, conversations and requests. Remove --account.',
    'account'
  );
}

/**
 * Commands that would use another key than `--key-from` names: two store a
 * key they are given, and one starts a command with flags of its own.
 */
const IGNORES_KEY_FROM: ReadonlySet<string> = new Set(['auth set-key', 'setup', 'with-retry']);

/** Refuse `--key-from` where it would change nothing, as {@link assertAccountApplies} does. */
export function assertKeyFromApplies(actionCommand: Command, globals: GlobalOptions): void {
  const path = commandPath(actionCommand);
  if (globals.keyFrom === undefined || !IGNORES_KEY_FROM.has(path)) return;
  throw new CliValidationError(
    `--key-from does not apply to \`kash ${path}\`.`,
    path === 'with-retry'
      ? 'Put it on the command after --, which sends the key.'
      : 'This command stores the key it is given. Remove --key-from.',
    'key-from'
  );
}

/** The `account` call option for an SDK method that accepts `Kash-Account`. */
export function accountOption(globals: GlobalOptions): { readonly account?: string } {
  return globals.account === undefined ? {} : { account: globals.account };
}

export function commandPath(cmd: Command): string {
  const names: string[] = [];
  for (let c: Command | null = cmd; c?.parent; c = c.parent) names.unshift(c.name());
  return names.join(' ');
}

function parseBoundedUnsigned(raw: string, name: string, min: number, max: number): number {
  // Same strict-shape rationale as `parsePositiveInt`: reject decimals
  // and scientific notation BEFORE `parseInt`'s silent precision loss
  // (`1.5 → 1`, `1e3 → 1`). Bounded numeric flags like `--max-retries`
  // shouldn't accept either form.
  if (!/^\+?\d+$/.test(raw)) {
    throw new CliValidationError(
      `--${name} must be an integer between ${String(min)} and ${String(max)}.`,
      `Got "${raw}". Pass digits only — no decimals or scientific notation.`,
      name
    );
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new CliValidationError(
      `--${name} must be an integer between ${String(min)} and ${String(max)}.`,
      `Got "${raw}".`,
      name
    );
  }
  return n;
}

function parseUrl(raw: string, name: string): string {
  let url: URL;
  try {
    // `new URL()` catches "no scheme", "no host", "malformed escape",
    // etc. — but it's permissive about the scheme. `file:`, `data:`,
    // `javascript:`, `about:` all parse cleanly. For an HTTP API
    // base URL, restricting to http/https is the right invariant
    // (defence-in-depth: even if the SDK forwards the URL to fetch
    // and refuses non-http schemes, we surface the error with a
    // clear field name).
    url = new URL(raw);
  } catch {
    throw new CliValidationError(
      `--${name} must be a valid URL.`,
      `Got "${raw}". Include the scheme, e.g. https://api.kash.bot/v1.`,
      name
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CliValidationError(
      `--${name} must use http:// or https:// (got "${url.protocol}").`,
      `Schemes like file:, data:, javascript:, and about: are rejected — they would either silently fail in the SDK or open an attack vector.`,
      name
    );
  }
  return raw;
}

/**
 * Parse a CLI flag value as a strictly positive integer.
 *
 * Throws a structured `CliValidationError` (with a `check_input`
 * action naming the bad field) so an AI agent gets `INVALID_INPUT`
 * with a concrete recovery hint instead of a NaN cascade.
 *
 * Exported because every command that takes a positive-integer flag
 * (`--limit`, `--timeout`, `--poll-interval`, …) routes through it
 * — keeps validation messages and error envelopes uniform.
 */
export function parsePositiveInt(raw: string, name: string): number {
  // `Number.parseInt('1.5', 10)` returns 1 and `Number.parseInt('1e3', 10)`
  // returns 1 — both are silent precision losses for what looks like
  // a typo. Reject the raw shape first (bare digits only, optional
  // leading +) so the user sees an explicit error instead of a value
  // they didn't type.
  if (!/^\+?\d+$/.test(raw)) {
    throw new CliValidationError(
      `--${name} must be a positive integer.`,
      `Got "${raw}". Pass digits only — no decimals, scientific notation, or sign except a leading +.`,
      name
    );
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new CliValidationError(
      `--${name} must be a positive integer.`,
      `Got "${raw}". Pass an integer > 0.`,
      name
    );
  }
  return n;
}

// Internal alias kept so the existing call sites in this file don't
// need to change. New consumers should import `parsePositiveInt`.
const parsePositive = parsePositiveInt;

/**
 * Recognise truthy env values the way every other tool does: `1`,
 * `true`, `yes`, `on` (case-insensitive). Empty string and `0` are
 * falsy. Anything else is a no-op rather than an error — env
 * pollution is common and shouldn't fail builds.
 */
function isTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}
