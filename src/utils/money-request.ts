/**
 * One request that moves money: a withdrawal, a trade, its confirmation, a
 * redemption, or a market request's submit or withdrawal. Every command that
 * sends one goes through {@link prepareMoneyRequest}, so they all keep the
 * same rules:
 *
 *   1. The request's identity is chosen and shown before it is sent, in
 *      every output mode, so an interrupted run does not lose it. A trade
 *      always carries a `clientRequestId`: the API releases an
 *      `Idempotency-Key` when it answers an error, even one sent after it
 *      recorded the trade, so only the id, which it keeps unique for good,
 *      always stops a second trade. A request whose identity cannot be shown,
 *      because nobody reads the output any more, is not sent.
 *   2. Once the request may have left this machine, its outcome is unknown
 *      until the API refuses the first attempt with its own code. An unknown
 *      outcome is `OUTCOME_UNKNOWN`, with its own exit status. It never reads
 *      as "nothing was sent", and it names the command that repeats the same
 *      request, never a fresh one.
 *   3. A request the API accepted, whose wait then ended, is
 *      `ACCEPTED_NOT_FINISHED`: following it is the next step, not sending
 *      it again.
 */

import { KashError } from '@kashdao/sdk';

import { CliError, CliValidationError, EXIT_CODES, causeMessage, toCliError } from '../errors.js';

import { setClosedPipeStatus } from './closed-pipe.js';
import { capitalize } from './formatting.js';
import { resolveIdempotencyKey, type IdempotencyFlags } from './idempotency.js';
import { commandLine } from './invocation.js';
import { nextCommand, sameKeyNote } from './next-command.js';
import { style } from './output.js';
import {
  currentRetryRun,
  reportRefused,
  showBeforeSending,
  type SentRequest,
} from './retry-run.js';

import type { GlobalOptions } from './global-options.js';
import type { Command } from 'commander';

export type MoneyRequestOptions = Pick<SentRequest, 'subject' | 'done'> & {
  /** The words of the read-only command that shows whether it went through. */
  readonly check: readonly string[];
  readonly flags: IdempotencyFlags & { readonly clientRequestId?: string };
  /** Whether the request is a trade, which carries a `clientRequestId`. */
  readonly isTrade?: boolean;
  /** The arguments a repeat shows, when the command's own can hold a secret. */
  readonly replayArgs?: readonly string[];
};

/** A `clientRequestId` as the API takes it. The SDK sends a digest of a longer key. */
const CLIENT_REQUEST_ID = /^[A-Za-z0-9_\-:.]{1,128}$/;

/** Refuse a `--client-request-id` the API would refuse, before anything is shown or sent. */
export function checkClientRequestId(id: string | undefined): void {
  if (id === undefined || CLIENT_REQUEST_ID.test(id)) return;
  throw new CliValidationError(
    '--client-request-id must be 1 to 128 characters of letters, digits, _ - : and .',
    'Pass your own id for the order, such as order-1042, or leave it out.',
    'client-request-id'
  );
}

export class MoneyRequest {
  constructor(
    /** The request, with its two commands as words. */
    private readonly request: Omit<SentRequest, 'check' | 'replay'> & {
      readonly check: readonly string[];
      readonly replay: readonly string[];
    },
    /** Whether an earlier run or attempt may have sent this same request. */
    readonly repeats: boolean
  ) {}

  /** The request as it is shown. Its commands name what this run acts as when they are read. */
  get sent(): SentRequest {
    const { check, replay } = this.request;
    return { ...this.request, check: nextCommand(check), replay: nextCommand(replay) };
  }

  get idempotencyKey(): string {
    return this.request.idempotencyKey;
  }

  get clientRequestId(): string | undefined {
    return this.request.clientRequestId;
  }

  /** Show the identity on stderr, in every output mode. Await it right before the request is sent. */
  async announce(globals: Pick<GlobalOptions, 'json'>): Promise<void> {
    const { replay } = this.sent;
    const line = globals.json
      ? JSON.stringify({ event: 'sending', ...identityOf(this.sent), replay })
      : `${style.info('ℹ')} Sending with ${identityText(this.sent)}. To repeat this same request: ${replay}`;
    await showBeforeSending(this.sent, `${line}\n`);
    // From here a lost output hides a request that may have been carried out.
    setClosedPipeStatus(EXIT_CODES.OUTCOME_UNKNOWN);
  }

  /** The error for a request that failed. `map` words a refusal the API made. */
  failed(cause: unknown, map: (cause: unknown) => CliError = toCliError): CliError {
    // A failure that is not the SDK's came after the request may have left.
    if (!KashError.isKashError(cause) || cause.outcomeUnknown) {
      return outcomeUnknownError(this.sent, cause);
    }
    reportRefused();
    return this.refused(map(cause));
  }

  /** A refusal of this run, which says nothing about an earlier run of the same request. */
  refused(error: CliError): CliError {
    const note = `This answers only this attempt. An earlier one may have sent the same request: look with \`${this.sent.check}\`.`;
    return error.with({
      ...identityOf(this.sent),
      ...(this.repeats ? { suggestion: [error.suggestion, note].filter(Boolean).join(' ') } : {}),
    });
  }

  /** The error for a request the API accepted, when waiting for it to finish ended early. */
  notFinished(cause: unknown, follow: { readonly id: string; readonly command: string }): CliError {
    const { subject, done } = this.sent;
    return new CliError(
      `${capitalize(subject)} was ${done} (${follow.id}), and this run stopped waiting for it to finish: ${causeMessage(cause)}`,
      {
        code: 'ACCEPTED_NOT_FINISHED',
        exitCode: EXIT_CODES.ACCEPTED_NOT_FINISHED,
        suggestion: `Do not send it again. Follow it with \`${follow.command}\`.`,
        actionsOverride: [
          { type: 'run_command', command: follow.command, description: 'See where it is now.' },
        ],
        ...identityOf(this.sent),
        cause,
      }
    );
  }
}

/** The error for a request that may or may not have been carried out. */
export function outcomeUnknownError(sent: SentRequest, cause: unknown): CliError {
  const { subject, done, check, replay } = sent;
  const reason = causeMessage(cause).replace(/[\s.]+$/, '');
  const retryAfter = KashError.isKashError(cause) ? cause.retryAfterSeconds : undefined;
  return new CliError(
    `It is not known whether ${subject} was ${done} (${reason}). It was sent with ${identityText(sent)}.`,
    {
      code: 'OUTCOME_UNKNOWN',
      exitCode: EXIT_CODES.OUTCOME_UNKNOWN,
      suggestion: `Do not send a new one. Look with \`${check}\`, or repeat this same request, which is never ${done} twice: \`${replay}\`.${sameKeyNote(replay)}`,
      ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter * 1000 }),
      ...(KashError.isKashError(cause) ? { requestId: cause.requestId } : {}),
      actionsOverride: [
        { type: 'run_command', command: check, description: `See whether it was ${done}.` },
        {
          type: 'run_command',
          command: replay,
          description: `Repeat the same request. It is never ${done} twice.`,
        },
      ],
      ...identityOf(sent),
      cause,
    }
  );
}

/** Choose the identity of the request `cmd` is about to send. */
export function prepareMoneyRequest(cmd: Command, options: MoneyRequestOptions): MoneyRequest {
  const { flags, isTrade = false, subject, done, check } = options;
  const run = currentRetryRun();
  const idempotencyKey = resolveIdempotencyKey(flags);
  const clientRequestId = isTrade
    ? (flags.clientRequestId ?? tradeClientRequestId(idempotencyKey))
    : undefined;
  const named =
    flags.idempotencyKey !== undefined || (isTrade && flags.clientRequestId !== undefined);

  const replay = commandLine(cmd, {
    // `nextCommand` names what this run acts as.
    drop: ['autoIdempotencyKey', 'profile', 'config', 'keyFrom', 'baseUrl', 'account'],
    ...(options.replayArgs === undefined ? {} : { args: options.replayArgs }),
  });
  if (!named) replay.push(isTrade ? '--client-request-id' : '--idempotency-key', idempotencyKey);

  return new MoneyRequest(
    {
      subject,
      done,
      check,
      replay,
      idempotencyKey,
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
    },
    named || run?.repeats === true
  );
}

/** The trade id a key stands for; `undefined` for a key too long to be one, which the SDK digests. */
export function tradeClientRequestId(key: string): string | undefined {
  return CLIENT_REQUEST_ID.test(key) ? key : undefined;
}

function identityOf(sent: SentRequest): Pick<SentRequest, 'idempotencyKey' | 'clientRequestId'> {
  return {
    idempotencyKey: sent.idempotencyKey,
    ...(sent.clientRequestId === undefined ? {} : { clientRequestId: sent.clientRequestId }),
  };
}

function identityText(sent: SentRequest): string {
  return sent.clientRequestId === undefined
    ? `Idempotency-Key ${sent.idempotencyKey}`
    : `client request id ${sent.clientRequestId}`;
}
