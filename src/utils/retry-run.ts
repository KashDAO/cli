/**
 * What `kash with-retry` and the command it runs tell each other.
 *
 * The parent gives every attempt of a run the same idempotency key, in the
 * environment, so a repeat is the same request. Before an attempt sends
 * anything it asks the parent, over the IPC channel the parent opened, to
 * show what is about to be sent, and waits for the answer. So a request only
 * leaves once its id was shown, never after the parent has died, and the
 * parent can still name it when the attempt dies or a later one fails for
 * another reason.
 */

import { CliError } from '../errors.js';

import { show } from './closed-pipe.js';

/** What the parent tells an attempt. */
export type RetryRun = {
  /** The key every attempt sends. */
  readonly key: string;
  /** Whether an earlier attempt may have been carried out. */
  readonly repeats: boolean;
};

/** A request that moves money, as it is about to be sent. */
export type SentRequest = {
  /** With its article: `the withdrawal`, `the trade`. */
  readonly subject: string;
  /** What happened if it went through: `made`, `placed`. */
  readonly done: string;
  /** The read-only command that shows whether it did. */
  readonly check: string;
  /** The command that sends this same request again. */
  readonly replay: string;
  readonly idempotencyKey: string;
  /** Only a trade carries one. */
  readonly clientRequestId?: string;
};

const RETRY_RUN_ENV = 'KASH_INTERNAL_RETRY_RUN';

/** What an attempt tells the parent. */
export type AttemptMessage =
  /** Show `line`, then answer: only then is `sending` sent. */
  | { readonly sending: SentRequest; readonly line: string }
  /** The API refused what was sent: the attempt moved nothing. */
  | { readonly refused: true };

/** The environment an attempt starts with. */
export function retryRunEnv(run: RetryRun): Record<string, string> {
  return {
    [RETRY_RUN_ENV]: `${String(process.pid)} ${run.repeats ? 'repeat' : 'first'} ${run.key}`,
  };
}

/**
 * The run this process is an attempt of, or `undefined` when nothing wraps
 * it. Only `with-retry` opens the channel, so a copy of the environment that
 * leaks into a shell is ignored: a key inherited there would turn a new order
 * into a replay of an old one.
 */
export function currentRetryRun(): RetryRun | undefined {
  const [, attempt, key] = (process.env[RETRY_RUN_ENV] ?? '').split(' ');
  if (key === undefined || process.send === undefined) return undefined;
  return { key, repeats: attempt === 'repeat' };
}

/**
 * Show `line`, which names `request`, on the stderr the user sees, and return
 * once it is there. Ends the run or throws when it cannot be shown: then the
 * request must not be sent.
 */
export async function showBeforeSending(request: SentRequest, line: string): Promise<void> {
  if (currentRetryRun() === undefined) return await show(process.stderr, line);
  if (!(await askParent({ sending: request, line }))) {
    throw new CliError(
      `${request.subject} was not sent: the kash with-retry that started this attempt is gone.`,
      { code: 'ABORTED', actionsOverride: [] }
    );
  }
}

/** Tell the parent that the API refused what this attempt sent. Nothing happens outside a run. */
export function reportRefused(): void {
  if (currentRetryRun() !== undefined) process.send?.({ refused: true } satisfies AttemptMessage);
}

/** Send `message` and wait for the parent's answer; `false` when the parent is gone. */
async function askParent(message: AttemptMessage): Promise<boolean> {
  const [parent] = (process.env[RETRY_RUN_ENV] ?? '').split(' ');
  if (parent !== String(process.ppid) || !process.connected) return false;
  return await new Promise((resolve) => {
    const settle = (alive: boolean): void => {
      // Without listeners the channel no longer keeps the process running.
      process.off('message', onAnswer);
      process.off('disconnect', onGone);
      resolve(alive);
    };
    const onAnswer = (): void => settle(true);
    const onGone = (): void => settle(false);
    process.on('message', onAnswer);
    process.on('disconnect', onGone);
    process.send?.(message, undefined, undefined, (err) => {
      if (err !== null) onGone();
    });
  });
}
