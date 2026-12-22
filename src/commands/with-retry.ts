/**
 * `kash with-retry [opts] -- <command> [args...]` — run a kash command again
 * when it fails in a way that may pass.
 *
 * Spawns the same kash binary as a child process per attempt, streams its
 * stderr, and prints the stdout of the attempt that decides the run. When
 * the wrapped command uses `--json`, its error envelope's `code` and
 * `retryAfterMs` drive the wait; without one only the exit status is known,
 * and the run stops unless `--retry-without-json`.
 *
 * **One run is one request.** Every attempt gets the same idempotency key
 * (`utils/retry-run.ts`), and a trade the same `clientRequestId`, however
 * the wrapped command was written, so a repeat never moves money twice. That
 * is what makes it right to repeat an attempt whose outcome is unknown (exit
 * 3) or whose wait ended first (exit 4): the repeat finds the same request.
 *
 * **A later refusal does not settle an earlier attempt.** Once an attempt
 * may have been carried out, a run that ends on any other failure is
 * `OUTCOME_UNKNOWN`, and one that was accepted stays `ACCEPTED_NOT_FINISHED`.
 *
 * **Nothing is sent that could not be shown.** An attempt waits until this
 * process has shown the request's id, and sends nothing when it has gone.
 */

import { spawn } from 'node:child_process';

import { Command } from 'commander';

import { CliError, EXIT_CODES, toCliError } from '../errors.js';
import { setClosedPipeStatus, show } from '../utils/closed-pipe.js';
import { parsePositiveInt, readGlobals } from '../utils/global-options.js';
import { newIdempotencyKey } from '../utils/idempotency.js';
import { outcomeUnknownError } from '../utils/money-request.js';
import { log, style } from '../utils/output.js';
import {
  currentRetryRun,
  retryRunEnv,
  type AttemptMessage,
  type RetryRun,
  type SentRequest,
} from '../utils/retry-run.js';

type WithRetryOptions = {
  maxAttempts?: string;
  initialDelayMs?: string;
  maxDelayMs?: string;
  retryWithoutJson?: boolean;
};

/** Codes whose envelopes are worth retrying. Mirrors the SDK's policy. */
const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'RATE_LIMITED',
  'NETWORK',
  'TIMEOUT',
  'MAINTENANCE',
  'SERVER_ERROR',
]);

/** Codes that are explicitly NOT worth retrying — fail fast. */
const TERMINAL_CODES: ReadonlySet<string> = new Set([
  'INVALID_INPUT',
  'AUTH_REQUIRED',
  'INSUFFICIENT_SCOPE',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'CONFIGURATION',
]);

export const withRetryCommand = new Command('with-retry')
  .description('Re-run a kash command on recoverable failures (rate limits, transient errors).')
  .option('--max-attempts <n>', 'maximum total attempts including the first (default 5)', '5')
  .option(
    '--initial-delay-ms <n>',
    'starting backoff when the envelope has no retryAfterMs (default 1000)',
    '1000'
  )
  .option('--max-delay-ms <n>', 'cap on the per-attempt wait (default 30000)', '30000')
  .option(
    '--retry-without-json',
    'retry even when the inner command did not emit --json (no envelope to discriminate ' +
      'terminal from transient — opt in if you trust the inner command failed transiently)'
  )
  // Allow unknown options to flow through as positional args so the
  // wrapped command's flags don't get parsed by Commander as our own.
  .allowUnknownOption()
  .argument('<command...>', 'kash command + args; pass after `--` to disambiguate')
  .addHelpText(
    'after',
    `
Examples:
  $ kash with-retry --max-attempts 5 -- markets list --status ACTIVE --json
  $ kash with-retry -- trade buy <id> --outcome 0 --amount 10 --wait \\
      --client-request-id "$(cat order-1.id)" --json --quiet
  $ kash with-retry --max-attempts 3 -- health --json --quiet

Notes:
  - The wrapped command MUST come after \`--\` so its flags don't collide
    with with-retry's own.
  - Every attempt of one run sends the same request: the same idempotency
    key and, for a trade, the same client request id. A run places one trade
    or makes one withdrawal at most. Starting with-retry again is a new
    request, unless you pass the id or key the first run printed.
  - Exit 3 (OUTCOME_UNKNOWN) and exit 4 (ACCEPTED_NOT_FINISHED) are retried
    with that same request. A run that ends on one says so, with the command
    that checks or repeats it.
  - When the wrapped command emits --json, the error envelope's
    \`code\` / \`recoverable\` / \`retryAfterMs\` drive the retry. Recoverable
    codes (RATE_LIMITED, NETWORK, TIMEOUT, MAINTENANCE, SERVER_ERROR)
    retry; terminal codes (INVALID_INPUT, AUTH_REQUIRED, NOT_FOUND, …)
    fail fast.
  - Without --json on the inner command, we DO NOT retry by default —
    no envelope means we can't tell INVALID_INPUT from a transient
    NETWORK error, and retrying validation 5× wastes time. Pass
    --retry-without-json to force exponential backoff regardless.
`
  )
  .action(async (commandArgs: string[], options: WithRetryOptions, cmd: Command) => {
    const globals = readGlobals(cmd);

    const maxAttempts = options.maxAttempts
      ? parsePositiveInt(options.maxAttempts, 'max-attempts')
      : 5;
    const initialDelay = options.initialDelayMs
      ? parsePositiveInt(options.initialDelayMs, 'initial-delay-ms')
      : 1_000;
    const maxDelay = options.maxDelayMs
      ? parsePositiveInt(options.maxDelayMs, 'max-delay-ms')
      : 30_000;

    if (currentRetryRun() !== undefined) {
      throw new CliError('with-retry cannot run inside another with-retry.', {
        code: 'INVALID_INPUT',
        recoverable: true,
        suggestion: 'Use one with-retry and raise its --max-attempts.',
      });
    }
    if (commandArgs.length === 0) {
      throw new CliError('with-retry needs a command to run.', {
        code: 'INVALID_INPUT',
        recoverable: true,
        suggestion:
          'Pass the kash command after `--`, e.g. `kash with-retry -- health --json --quiet`.',
      });
    }

    try {
      await runWithRetry(commandArgs, {
        maxAttempts,
        initialDelay,
        maxDelay,
        humanMode: !globals.json,
        retryWithoutJson: options.retryWithoutJson === true,
      });
    } catch (cause) {
      throw toCliError(cause);
    }
  });

type RunOptions = {
  readonly maxAttempts: number;
  readonly initialDelay: number;
  readonly maxDelay: number;
  readonly humanMode: boolean;
  readonly retryWithoutJson: boolean;
};

async function runWithRetry(args: readonly string[], opts: RunOptions): Promise<void> {
  const key = newIdempotencyKey();
  /** The request of the last attempt that may have been carried out. */
  let unsettled: SentRequest | undefined;
  /** The last attempt whose request the API accepted. */
  let accepted: RunResult | undefined;

  for (let attempt = 1; ; attempt++) {
    const repeats = unsettled !== undefined || accepted !== undefined;
    const result = await runOnce(args, { key, repeats });

    if (result.exitCode === EXIT_CODES.OK) {
      // Success — replay captured stdout (stderr was already streamed
      // live by runOnce). The inner command's JSON / table output is
      // what the user wants on the success path.
      await show(process.stdout, result.stdout);
      process.exit(EXIT_CODES.OK);
    }
    if (isUnsettled(result)) unsettled = result.sent ?? unsettled;
    if (result.exitCode === EXIT_CODES.ACCEPTED_NOT_FINISHED) accepted = result;
    const mayHaveMoved = unsettled !== undefined || accepted !== undefined;
    setClosedPipeStatus(mayHaveMoved ? EXIT_CODES.OUTCOME_UNKNOWN : EXIT_CODES.GENERIC);

    // Non-zero exit — the JSON error envelope (if --json was set on
    // the inner command) lives on stdout. Fall back to stderr for
    // commands that route errors that way.
    const envelope = parseErrorEnvelope(result.stdout) ?? parseErrorEnvelope(result.stderr);
    const code = envelope?.error.code;
    const retry = shouldRetry(result.exitCode, envelope, opts);

    if (!retry || attempt >= opts.maxAttempts) {
      if (opts.humanMode) {
        const reason = !retry ? 'non-recoverable error' : 'max attempts exhausted';
        log.error(`with-retry: ${reason} after attempt ${String(attempt)} (${code ?? 'unknown'}).`);
      }
      return await finish(result, { unsettled, accepted, message: envelope?.error.message });
    }

    // Recoverable — compute wait and retry. Drop the inner output
    // for failed-but-retried attempts so the user only sees the
    // final outcome.
    const wait = computeWait(envelope?.error.retryAfterMs, attempt, opts);
    if (opts.humanMode) {
      process.stderr.write(
        `${style.dim(
          `with-retry: attempt ${String(attempt)}/${String(opts.maxAttempts)} failed (${code ?? 'unknown'}); retrying in ${String(wait)}ms…`
        )}\n`
      );
    }
    await sleep(wait);
  }
}

/**
 * Whether a failed attempt may have been carried out: it said its outcome is
 * unknown, or it sent its request and then ended, however it ended, without
 * saying that the API refused or accepted it.
 */
function isUnsettled(result: RunResult): boolean {
  if (result.exitCode === EXIT_CODES.OUTCOME_UNKNOWN) return true;
  if (result.exitCode === EXIT_CODES.ACCEPTED_NOT_FINISHED) return false;
  return result.sent !== undefined && !result.refused;
}

/** Whether to run again. Exit 3 and 4 always may: the next attempt is the same request. */
function shouldRetry(
  exitCode: number,
  envelope: ReturnType<typeof parseErrorEnvelope>,
  opts: RunOptions
): boolean {
  return (
    exitCode === EXIT_CODES.OUTCOME_UNKNOWN ||
    exitCode === EXIT_CODES.ACCEPTED_NOT_FINISHED ||
    decideRetry(envelope?.error.code, envelope?.error.recoverable, {
      retryWithoutJson: opts.retryWithoutJson,
    })
  );
}

/** End a run that did not succeed, saying what is known of its request. */
async function finish(
  last: RunResult,
  run: {
    readonly unsettled: SentRequest | undefined;
    readonly accepted: RunResult | undefined;
    readonly message: string | undefined;
  }
): Promise<never> {
  const { accepted, unsettled } = run;
  if (
    accepted === undefined &&
    unsettled !== undefined &&
    last.exitCode !== EXIT_CODES.OUTCOME_UNKNOWN
  ) {
    const message =
      run.message ?? `the last attempt ended with exit status ${String(last.exitCode)}`;
    throw outcomeUnknownError(unsettled, new Error(message));
  }
  // An accepted request stays accepted, whatever a later attempt answered.
  const deciding = accepted ?? last;
  if (deciding !== last && deciding.sent !== undefined) {
    log.error(
      `with-retry: an earlier attempt was accepted. Do not send it again: look with \`${deciding.sent.check}\`.`
    );
  }
  // Stderr already streamed live during the attempt, so don't double-print it.
  setClosedPipeStatus(deciding.exitCode);
  await show(process.stdout, deciding.stdout);
  process.exit(deciding.exitCode);
}

type RunResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The request it was allowed to send, when it had one that moves money. */
  readonly sent: SentRequest | undefined;
  /** Whether it said that the API refused that request. */
  readonly refused: boolean;
};

/**
 * Spawn the kash CLI as a child process. Captures both stdout and
 * stderr — stdout because that's where the JSON error envelope lives
 * (via `printJson`); stderr because human-mode error rendering goes
 * there. We replay the captured streams to the user only after the
 * retry decision is made, to avoid showing transient failures.
 */
async function runOnce(args: readonly string[], run: RetryRun): Promise<RunResult> {
  return await new Promise((resolve, reject) => {
    // process.argv[1] points at `dist/index.js` (or the published
    // bin's entry). Re-invoking via `process.execPath` avoids relying
    // on the shell `kash` lookup, which may not be on PATH for the
    // child (e.g. when `kash` was invoked via npx).
    const node = process.execPath;
    const entry = process.argv[1];
    if (!entry) {
      reject(
        new CliError('with-retry: cannot determine kash entry path.', {
          code: 'CONFIGURATION',
          recoverable: false,
          suggestion: 'Invoke `kash` directly rather than through a wrapper that clears argv[1].',
        })
      );
      return;
    }

    const child = spawn(node, [entry, ...args], {
      // stdin: 'ignore' (NOT 'inherit'). With inherit, an inner
      // command that prompts for input (`kash auth set-key` without
      // --from-stdin, an interactive `kash setup`) would silently
      // hang on retry — the prompt waits for input but the parent's
      // stdin has already been consumed (or is non-interactive in
      // the CI case). A retry loop should never be holding an
      // interactive prompt; if the inner command needs stdin, the
      // user runs it directly. `kash with-retry` is for commands
      // that read auth/config from env or pre-set state.
      // stdout + stderr stay piped so we can capture and re-emit. The
      // IPC channel carries the request the child is about to send.
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      // Inherit env so the child sees KASH_API_KEY, KASH_PROFILE, etc.
      env: { ...process.env, ...retryRunEnv(run) },
    });

    let sent: SentRequest | undefined;
    let refused = false;
    child.on('message', (raw) => {
      // The child is this same program, started here: the shape is ours.
      const message = raw as AttemptMessage;
      if ('refused' in message) {
        refused = true;
        return;
      }
      show(process.stderr, message.line).then(() => {
        sent = message.sending;
        setClosedPipeStatus(EXIT_CODES.OUTCOME_UNKNOWN);
        // An attempt that died meanwhile sent nothing, and needs no answer.
        child.send({ shown: true }, () => undefined);
      }, reject);
    });

    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderr += text;
      // Stream stderr through live too — the inner command's progress
      // logs (spinners, retries) shouldn't get held back. The final
      // envelope at the very end is what we'll re-parse.
      process.stderr.write(text);
    });

    child.on('error', (err) => reject(err));
    // `close`, not `exit`: the pipes are drained by then, so the envelope is whole.
    child.on('close', (exitCode, signal) => {
      // A signal-killed child gets exitCode null. Map to a non-zero
      // sentinel so the retry loop treats it as a failure.
      const code = exitCode ?? (signal === null ? 1 : 128);
      resolve({ exitCode: code, stdout, stderr, sent, refused });
    });
  });
}

type ParsedEnvelope = {
  readonly error: {
    readonly code: string;
    readonly message?: string;
    readonly recoverable?: boolean;
    readonly retryAfterMs?: number;
  };
};

/** A line that starts a JSON object, on its own line or as the first of several. */
const OBJECT_START = /^\{/gm;

/**
 * Find the last `CliErrorEnvelope` in a captured stream, compact or
 * pretty-printed, among log lines and other records (`{partial: true}`
 * comes before the envelope of a `--wait` that ended early).
 */
export function parseErrorEnvelope(stream: string): ParsedEnvelope | undefined {
  const starts = [...stream.matchAll(OBJECT_START)].map((match) => match.index).reverse();
  for (const start of starts) {
    const rest = stream.slice(start);
    const line = rest.split('\n', 1)[0] ?? '';
    const envelope = envelopeIn(line) ?? envelopeIn(rest);
    if (envelope !== undefined) return envelope;
  }
  return undefined;
}

function envelopeIn(text: string): ParsedEnvelope | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const error = (parsed as { error?: Record<string, unknown> } | null)?.error;
  if (typeof error?.['code'] !== 'string') return undefined;
  const { code, message, recoverable, retryAfterMs } = error;
  return {
    error: {
      code,
      ...(typeof message === 'string' ? { message } : {}),
      ...(typeof recoverable === 'boolean' ? { recoverable } : {}),
      ...(typeof retryAfterMs === 'number' ? { retryAfterMs } : {}),
    },
  };
}

/**
 * Decide whether to retry based on the envelope. Sources of truth, in
 * order:
 *   1. Explicit allow-list of retryable codes — wins.
 *   2. Explicit deny-list of terminal codes — fails fast.
 *   3. The envelope's own `recoverable: boolean` — fallback for codes
 *      we don't have a strong opinion about.
 *   4. No envelope at all (non-JSON inner command, or stdout that
 *      doesn't parse) — DO NOT retry by default. Without an envelope
 *      we can't tell INVALID_INPUT (terminal) from a transient
 *      NETWORK timeout, and retrying validation errors 5× wastes
 *      time and confuses operators. Users who want unconditional
 *      retries can pass `--retry-without-json`.
 *
 * The "no-envelope = no-retry" default is the safe one. The previous
 * behaviour (assume-retryable) caused `with-retry -- trade buy <bad-id>
 * --outcome 0 --amount 10` to retry 5× on INVALID_INPUT — observable
 * confusion in the wild.
 */
export function decideRetry(
  code: string | undefined,
  envelopeRecoverable: boolean | undefined,
  options: { retryWithoutJson: boolean } = { retryWithoutJson: false }
): boolean {
  if (code === undefined) {
    // No envelope. Caller's policy wins.
    return options.retryWithoutJson;
  }
  if (RETRYABLE_CODES.has(code)) return true;
  if (TERMINAL_CODES.has(code)) return false;
  return envelopeRecoverable ?? true;
}

/**
 * Wait time for the next attempt. Server-driven `retryAfterMs` wins;
 * otherwise exponential (initial * 2^(attempt-1), capped at maxDelay).
 */
export function computeWait(
  retryAfterMs: number | undefined,
  attempt: number,
  opts: { initialDelay: number; maxDelay: number }
): number {
  if (retryAfterMs !== undefined && retryAfterMs > 0) {
    return Math.min(retryAfterMs, opts.maxDelay);
  }
  const exp = opts.initialDelay * 2 ** (attempt - 1);
  return Math.min(exp, opts.maxDelay);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
