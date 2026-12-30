/**
 * What the agent account commands (`kash signup`, `kash keys`, `kash recover`)
 * share: the profile's account, the issue that never reports a replay as a
 * key, the flag checks, and the error advice of the account-secret routes.
 *
 * The account secret is read from the profile's account file only and is
 * never printed, logged or passed on the command line, so no shell history,
 * process list or log ever holds it. The commands that use
 * it build their client without the profile's API key: those routes take
 * the secret and no key.
 */

import { randomUUID } from 'node:crypto';

import { KashError, KashValidationError } from '@kashdao/sdk';
import { ACCOUNT_KEY_SCOPES } from '@kashdao/sdk/accounts';
import ora from 'ora';

import { CliConfigurationError, CliError, CliValidationError, toCliError } from '../errors.js';

import { agentAccountSnapshot, WEBHOOK_URL_MAX_LENGTH } from './agent-account-store.js';
import { buildClient } from './client.js';
import {
  ConfigChangedError,
  resolveConfigPathsForOverride,
  updateAgentAccount,
  type ProfilePatch,
  type ResolvedConfig,
} from './config-store.js';
import { parsePositiveInt } from './global-options.js';
import { shellQuote } from './invocation.js';
import { nextCommand, type CommandKey } from './next-command.js';
import { isQuiet, log, print, style } from './output.js';
import { errorCode } from './physical-path.js';
import { holdsCredential } from './scrub.js';
import { rotateSecretWith } from './secret-files.js';

import type { AgentAccountSnapshot, KeyRequestPending } from './agent-account-store.js';
import type { GlobalOptions } from './global-options.js';
import type { KashClient } from '@kashdao/sdk';
import type {
  AccountKeyRequest,
  AccountKeyScope,
  AccountKeyWaitEvent,
  IssuedAccountKey,
  RecoveredAccountKey,
} from '@kashdao/sdk/accounts';

/** Where the Kash Terms of Use are published. */
export const TERMS_URL = 'https://kash.bot/terms-of-use';

/** Who to contact about an account that could not be created or is suspended. */
export const SUPPORT_EMAIL = 'support@kash.bot';

/** The longest account or key name the API takes. */
const NAME_MAX_LENGTH = 80;

/** The most scopes one key may be issued with: each scope a user key may hold, once. */
const MAX_SCOPES = ACCOUNT_KEY_SCOPES.length;

/** A Unicode control character: the API refuses them in names. */
const CONTROL_CHARACTER = /\p{Cc}/u;

/** The words of a recovery: its name is the caller's to choose. */
const RECOVER = 'recover --name <name>';

/** The suggestion when a profile holds no agent account. */
export function noAgentAccountAdvice(): string {
  return `Keys for a person's account are made in the webapp; an agent account starts with \`${nextCommand('signup --accept-terms <YYYY-MM-DD>')}\`.`;
}

/** A profile's agent account, as the account-secret routes need it. */
export type AgentAccount = {
  readonly client: KashClient;
  readonly config: ResolvedConfig;
  readonly signupId: string;
  readonly accountSecret: string;
  /** The account as this command last read or wrote it: what its next write expects. */
  readonly state: AgentAccountSnapshot;
};

/**
 * Build a client without the API key and read the profile's agent account.
 * A profile with no sign-up id or no secret is CONFIGURATION, naming the
 * webapp for a person's account and `kash signup` for an agent's. While a
 * rotation of the account secret has not finished, either secret may be
 * the account's, so every other command is refused until
 * `kash account rotate-secret` finishes it (`rotation: true` is that
 * command).
 */
export async function loadAgentAccount(
  globals: GlobalOptions,
  options: { readonly rotation?: boolean } = {}
): Promise<AgentAccount> {
  const { client, config } = await buildClient({ omitApiKey: true, globals });
  if (config.signupId === undefined || config.accountSecret === undefined) {
    throw new CliConfigurationError(
      `Profile "${config.profile}" holds no agent account.`,
      noAgentAccountAdvice()
    );
  }
  if (config.secretRotationPending !== undefined && options.rotation !== true) {
    throw new CliValidationError(
      `A rotation of the account secret of profile "${config.profile}" did not finish: until it does, this command cannot tell which secret opens the account.`,
      `Run \`${nextCommand('account rotate-secret')}\` to finish it.`
    );
  }
  return {
    client,
    config,
    signupId: config.signupId,
    accountSecret: config.accountSecret,
    state: agentAccountSnapshot(config, config.accountGeneration),
  };
}

/** The write options that target the profile a command read. */
export function profileWriteOptions(
  config: ResolvedConfig,
  globals: GlobalOptions
): { readonly profile: string; readonly configPath?: string } {
  return {
    profile: config.profile,
    ...(globals.configPath === undefined ? {} : { configPath: globals.configPath }),
  };
}

/** The config file a command reads and writes. */
export function configFileOf(globals: GlobalOptions): string {
  return resolveConfigPathsForOverride(globals.configPath).file;
}

/** Check a `--name` / `--key-name` value: 1 to 80 characters, no control characters. */
export function checkName(value: string, flag: string): string {
  if (value.length === 0 || value.length > NAME_MAX_LENGTH || CONTROL_CHARACTER.test(value)) {
    throw new CliValidationError(
      `--${flag} must be 1 to ${NAME_MAX_LENGTH} characters with no control characters.`,
      undefined,
      flag
    );
  }
  if (holdsCredential(value)) {
    // Not repeated: Kash stores a name and shows it in every list.
    throw new CliValidationError(
      `--${flag} is a key or a secret, not a name. Nothing was sent to Kash.`,
      'Choose a short name that says what it is for.',
      flag
    );
  }
  return value;
}

/**
 * Parse `--webhook-url <url>`: an absolute http(s) URL of at most 2048
 * characters, or `undefined` when the flag was not passed. Whether Kash
 * delivers to it (HTTPS, a public address) is the API's check
 * (`WEBHOOK_URL_INVALID`, nothing issued).
 */
export function parseWebhookUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let protocol: string | undefined;
  try {
    protocol = new URL(raw).protocol;
  } catch {
    protocol = undefined;
  }
  if (raw.length > WEBHOOK_URL_MAX_LENGTH || (protocol !== 'https:' && protocol !== 'http:')) {
    throw new CliValidationError(
      `--webhook-url must be an absolute https URL of at most ${String(WEBHOOK_URL_MAX_LENGTH)} characters.`,
      "The key's webhooks are delivered there, signed with a secret of the key's own.",
      'webhook-url'
    );
  }
  return raw;
}

/**
 * Parse `--scopes a,b`: 1 to `ACCOUNT_KEY_SCOPES.length` scopes, none empty or repeated. `undefined`
 * when the flag was not passed (the API issues the default scopes).
 */
export function parseScopes(raw: string | undefined): readonly AccountKeyScope[] | undefined {
  if (raw === undefined) return undefined;
  const scopes = raw.split(',').map((scope) => scope.trim());
  if (
    scopes.length > MAX_SCOPES ||
    scopes.some((scope) => scope.length === 0) ||
    new Set(scopes).size !== scopes.length
  ) {
    throw new CliValidationError(
      `--scopes must be 1 to ${MAX_SCOPES} comma-separated scopes, none repeated.`,
      'Omit --scopes for the default scopes (read markets, quote, read the portfolio, read and place trades, manage webhooks).',
      'scopes'
    );
  }
  return scopes;
}

/** Parse a list's `--limit`: 1 to 100, or `undefined` for the API's default (50). */
export function parseListLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const limit = parsePositiveInt(raw, 'limit');
  if (limit > 100) {
    throw new CliValidationError('--limit must be between 1 and 100.', undefined, 'limit');
  }
  return limit;
}

/**
 * Print a key's webhook signing secret, for `--show-key` and `--show-secret`.
 * The API returns it once, in the answer that issued the key. Nothing when
 * the key has no webhook URL. `key` is where the new key was kept; a key that
 * was only printed is named by its id, for no command can send it.
 */
export function printWebhookSecret(
  issuedOnce: string | undefined,
  key: CommandKey | { readonly printedKeyId: string }
): void {
  if (issuedOnce === undefined) return;
  print(`  ${style.dim('Webhook secret')} ${issuedOnce}`);
  const again =
    typeof key === 'object' && 'printedKeyId' in key
      ? `If you lose it, save key ${key.printedKeyId} in a private file and rotate the secret with that key.`
      : `This makes a new one: ${rotateSecretWith(key)}`;
  log.warn(
    `The webhook signing secret is shown once: store it in your webhook receiver now. ${again}`
  );
}

/** A spinner driven by the issue's wait events, or none in `--json` / `--quiet`. */
export function keyWaitSpinner(json: boolean): {
  readonly onWait?: (event: AccountKeyWaitEvent) => void;
  readonly stop: () => void;
} {
  if (json || isQuiet()) return { stop: () => undefined };
  const spinner = ora({ text: 'Issuing the API key…', stream: process.stderr }).start();
  return {
    onWait: (event) => {
      const seconds = Math.ceil(event.delayMs / 1000);
      spinner.text =
        event.reason === 'provisioning'
          ? `The account is being created; asking again in ${String(seconds)}s…`
          : `The account's request budget is spent; asking again in ${String(seconds)}s…`;
    },
    stop: () => {
      spinner.stop();
    },
  };
}

/** The body of a key the agent account issues. */
export type AgentKeyRequest = {
  readonly name: string;
  readonly scopes?: readonly AccountKeyScope[] | undefined;
  /** Where the key's webhooks are delivered; the issued key then carries `webhookSecret` once. */
  readonly webhookUrl?: string | undefined;
};

/**
 * Issue a key with the account secret and return it.
 *
 * Each request's `Idempotency-Key` is written to the profile (0600) before
 * it is sent, and a pending issue of the same body is resumed with its key.
 * So a run that crashed after the API issued a key but before the CLI
 * stored it is answered on re-run with a replay (`200`) naming that key,
 * never a second key that nobody holds. A replay means the key's plaintext
 * is lost: the key is revoked with the secret (unless it already is) and
 * one more key is issued with a new, again stored, `Idempotency-Key`. A
 * second replay is CONFLICT: retrying in a loop could only issue and revoke
 * keys without end.
 *
 * The run that sent the request first may still be going, and about to report
 * that very key. So a replay is claimed ({@link claimKeyRequest}) before the
 * key is revoked: of two runs that overlap, one gets a key and the other is
 * refused with CONFLICT.
 *
 * The pending request stays in the profile until the caller stores the key
 * with {@link finishKeyRequest}, or until an answer shows that nothing was
 * issued, which clears it before the error is thrown. Every write here
 * expects the account as this run last left it, so a request another
 * `kash` process stored meanwhile is never overwritten or cleared: the
 * write is refused with CONFLICT. The API keeps a request's record for 24 hours, so a pending issue
 * older than {@link PENDING_KEY_REQUEST_MAX_AGE_MS} is not resumed: a key
 * it issued may still be active, and the command says how to find it.
 */
export async function issueAgentKey(
  account: AgentAccount,
  body: AgentKeyRequest,
  options: KeyRequestOptions
): Promise<KeyRequestResult<IssuedAccountKey>> {
  const { client, signupId, accountSecret } = account;
  const request = keyRequestBody(accountSecret, body);
  const issue = async (
    state: PendingState,
    resumed: boolean
  ): ReturnType<KashClient['accounts']['issueKey']> =>
    await forgetOnRefusal(options.writeOptions, { state, resumed }, async () =>
      client.accounts.issueKey(signupId, request, {
        idempotencyKey: pendingKeyOf(state),
        ...(options.onWait === undefined ? {} : { onWait: options.onWait }),
      })
    );

  const resumable = await resumableKey(account.state, 'issue', body, options);
  let state =
    resumable ?? (await storePendingKeyRequest(account.state, 'issue', body, options.writeOptions));
  const first = await issue(state, resumable !== undefined);
  if (first.kind === 'issued') return { key: first.key, state };
  if (first.key.status !== 'revoked') {
    state = await claimKeyRequest(state, options.writeOptions);
    await client.accounts.revokeKey(signupId, first.key.id, { accountSecret });
  }
  state = await storePendingKeyRequest(state, 'issue', body, options.writeOptions);
  const second = await issue(state, false);
  if (second.kind === 'issued') return { key: second.key, state };
  throw replayedTwice(signupId);
}

/**
 * Recover the account: revoke every active key and issue one. Each
 * attempt's `Idempotency-Key` is stored first, as for {@link issueAgentKey},
 * and a pending recovery of the same body is resumed. A replay means an
 * earlier attempt recovered and its key is lost; one more recovery with a
 * new key revokes that key too. A second replay is CONFLICT, as for an
 * issue. A pending issue is not resumed: the recovery revokes the key it
 * issued. For the same reason a pending recovery older than the API's
 * 24-hour record starts afresh: the new recovery revokes whatever the lost
 * one issued.
 */
export async function recoverAgentAccount(
  account: AgentAccount,
  body: AgentKeyRequest,
  options: Pick<KeyRequestOptions, 'writeOptions'>
): Promise<KeyRequestResult<RecoveredAccountKey>> {
  const { client, signupId, accountSecret } = account;
  const request = keyRequestBody(accountSecret, body);
  const resumable = await resumableKey(account.state, 'recover', body, options);
  let state =
    resumable ??
    (await storePendingKeyRequest(account.state, 'recover', body, options.writeOptions));
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (attempt > 1) {
      state = await storePendingKeyRequest(state, 'recover', body, options.writeOptions);
    }
    const sent = { state, resumed: resumable !== undefined && attempt === 1 };
    const result = await forgetOnRefusal(options.writeOptions, sent, async () =>
      client.accounts.recover(signupId, request, { idempotencyKey: pendingKeyOf(sent.state) })
    );
    if (result.kind === 'issued') return { key: result.key, state };
  }
  throw replayedTwice(signupId);
}

/**
 * A key a request issued, with the account as the request left it: its
 * pending request still stored, for {@link finishKeyRequest} to expect.
 */
export type KeyRequestResult<K> = {
  readonly key: K;
  readonly state: AgentAccountSnapshot;
};

/**
 * Clear the pending request that issued a key, with `profile` (the key's
 * store, when the command keeps it) in the same write, so a crash between
 * the two resumes the request and revokes the key it issued. It clears the
 * request only while the account is still as this run left it, at the
 * same generation: a resume by another process may have answered this
 * very request with a replay and revoked the key, even when the account
 * again looks the same. Otherwise it stores nothing and refuses with
 * {@link keyNotConfirmedError}, so the command never reports the key as
 * usable.
 */
export async function finishKeyRequest(
  issued: KeyRequestResult<{ readonly id: string }>,
  writeOptions: ReturnType<typeof profileWriteOptions>,
  write: { readonly profile?: ProfilePatch; readonly expectApiKey?: string | undefined } = {}
): Promise<void> {
  try {
    await updateAgentAccount(
      {
        expect: issued.state,
        unset: ['keyRequestPending'],
        ...(write.profile === undefined ? {} : { profile: write.profile }),
        ...('expectApiKey' in write ? { expectProfile: { apiKey: write.expectApiKey } } : {}),
      },
      writeOptions
    );
  } catch (cause) {
    if (cause instanceof ConfigChangedError) {
      throw keyNotConfirmedError(issued.key.id, writeOptions.profile, cause);
    }
    throw cause;
  }
}

/**
 * The CONFLICT of a key whose request another `kash` process touched before
 * this run could store it: that process may have resumed the request,
 * revoked the key and issued another, so the key is neither stored nor
 * printed. The id is not a credential.
 */
export function keyNotConfirmedError(keyId: string, profile: string, cause: unknown): CliError {
  return new CliError(
    `Another kash process changed the agent account of profile "${profile}" while this command issued key ${keyId}. The key is not stored or shown: that process may have revoked it.`,
    {
      code: 'CONFLICT',
      recoverable: true,
      suggestion: `Check the account's keys with \`${nextCommand('keys list')}\`. If ${keyId} is still active, revoke it with \`${nextCommand(['keys', 'revoke', keyId])}\`: nobody holds it. Then re-run the command if it still applies.`,
      actionsOverride: [],
      cause,
    }
  );
}

/** What {@link issueAgentKey} needs beyond the account and the body. */
export type KeyRequestOptions = {
  /** The profile the pending request is written to. */
  readonly writeOptions: ReturnType<typeof profileWriteOptions>;
  readonly onWait?: ((event: AccountKeyWaitEvent) => void) | undefined;
};

/**
 * How old a pending key request may be and still be resumed. The API keeps
 * a request's record for 24 hours (`api_key_issue_idempotency`); the hour
 * of margin covers clock skew and a run that is slow to reach the API.
 */
export const PENDING_KEY_REQUEST_MAX_AGE_MS = 23 * 60 * 60 * 1000;

function keyRequestBody(accountSecret: string, body: AgentKeyRequest): AccountKeyRequest {
  return {
    accountSecret,
    name: body.name,
    ...(body.scopes === undefined ? {} : { scopes: body.scopes }),
    ...(body.webhookUrl === undefined ? {} : { webhookUrl: body.webhookUrl }),
  };
}

/**
 * Write a new `Idempotency-Key` for `action` to the profile, expecting the
 * account as `expected`, and return the account as it now is.
 */
async function storePendingKeyRequest(
  expected: AgentAccountSnapshot,
  action: KeyRequestPending['action'],
  body: AgentKeyRequest,
  writeOptions: ReturnType<typeof profileWriteOptions>
): Promise<PendingState> {
  const keyRequestPending: KeyRequestPending = {
    action,
    idempotencyKey: randomUUID(),
    name: body.name,
    ...(body.scopes === undefined ? {} : { scopes: [...body.scopes] }),
    ...(body.webhookUrl === undefined ? {} : { webhookUrl: body.webhookUrl }),
    createdAt: new Date().toISOString(),
  };
  const { account } = await updateAgentAccount(
    { expect: expected, set: { keyRequestPending } },
    writeOptions
  );
  return { ...account, keyRequestPending };
}

/**
 * Take a pending request over from the run that sent it, before revoking the
 * key it issued. From here that run cannot store or report the key
 * ({@link finishKeyRequest} no longer finds the account as it left it); if it
 * already has, this refuses and the key stands. The `Idempotency-Key` stays,
 * so a run that dies between the claim and the revoke leaves a request that
 * the next run resumes: a claim is not a lock.
 */
async function claimKeyRequest(
  state: PendingState,
  writeOptions: ReturnType<typeof profileWriteOptions>
): Promise<PendingState> {
  const keyRequestPending = { ...state.keyRequestPending, claimedBy: randomUUID() };
  const { account } = await updateAgentAccount(
    { expect: state, set: { keyRequestPending } },
    writeOptions
  );
  return { ...account, keyRequestPending };
}

/** The account with the pending request a key request is sent under. */
type PendingState = AgentAccountSnapshot & { readonly keyRequestPending: KeyRequestPending };

/** The `Idempotency-Key` the request is sent with. */
function pendingKeyOf(state: PendingState): string {
  return state.keyRequestPending.idempotencyKey;
}

/**
 * Run a key request; when its error shows that nothing was issued, clear
 * the pending request before rethrowing, so the next command is not
 * refused for a request that left nothing behind. A failure to clear it is
 * a warning: the API's refusal stays the error the command reports, and a
 * request left pending is only repeated with the same `Idempotency-Key`.
 */
async function forgetOnRefusal<T>(
  writeOptions: ReturnType<typeof profileWriteOptions>,
  sent: { readonly state: PendingState; readonly resumed: boolean },
  send: () => Promise<T>
): Promise<T> {
  try {
    return await send();
  } catch (cause) {
    if (provesNothingIssued(cause, sent.resumed)) {
      try {
        // Only the request this run sent: one another process stored since stays.
        await updateAgentAccount(
          { expect: sent.state, unset: ['keyRequestPending'] },
          writeOptions
        );
      } catch (clearCause) {
        log.warn(
          `Could not clear the refused key request from the profile (${failureCode(clearCause)}); the next key command repeats it with the same Idempotency-Key, or run \`${nextCommand(RECOVER)}\`.`
        );
      }
    }
    throw cause;
  }
}

/** The code that names why a write failed, for a warning; never its message. */
export function failureCode(cause: unknown): string {
  return errorCode(cause) ?? 'UNEXPECTED';
}

/**
 * Whether an error of a key issue or recovery shows that it issued no key,
 * so its pending request protects nothing:
 *
 *   - the SDK refused the body before sending it;
 *   - `400`, `403`, `404` or `422` to the first attempt of a request this
 *     run started: refused before any key is written. To a repeat they say
 *     nothing about the attempt before, whose answer was lost;
 *   - `403 ACCOUNT_API_SUSPENDED`: suspending an account revokes every key
 *     it holds, so no key an earlier attempt may have issued is left active;
 *   - `409 ACTIVE_KEY_LIMIT_REACHED`: the API answers a replay before it
 *     counts keys, so a request that had issued one would have been
 *     replayed instead.
 *
 * Every other answer (a `409` of the idempotency record or of provisioning,
 * a `429`, a `5xx`, a timeout, a lost connection) may follow a key that was
 * issued, and keeps the pending request for the resume.
 */
function provesNothingIssued(cause: unknown, resumed: boolean): boolean {
  if (!(cause instanceof KashError)) return false;
  const status = cause.statusCode;
  if (status === undefined) {
    return cause instanceof KashValidationError && cause.context === undefined;
  }
  if (cause.code === 'ACTIVE_KEY_LIMIT_REACHED' || cause.code === 'ACCOUNT_API_SUSPENDED') {
    return true;
  }
  if (resumed || cause.outcomeUnknown) return false;
  return status === 400 || status === 403 || status === 404 || status === 422;
}

/**
 * The account holding the pending request this run repeats, or `undefined`
 * to start afresh. A pending request of the same action with
 * another body is refused, since sending a new one would leave the key the
 * pending one may have issued active and unknown. A pending issue under a
 * recovery starts afresh: the recovery revokes whatever it issued.
 *
 * A pending issue older than {@link PENDING_KEY_REQUEST_MAX_AGE_MS} would
 * no longer be answered with a replay, so it is dropped and the command is
 * refused, naming how to find a key it may have issued. A pending recovery
 * that old starts afresh.
 */
async function resumableKey(
  state: AgentAccountSnapshot,
  action: KeyRequestPending['action'],
  body: AgentKeyRequest,
  options: Pick<KeyRequestOptions, 'writeOptions'>
): Promise<PendingState | undefined> {
  const pending = state.keyRequestPending;
  if (pending === undefined) return undefined;
  if (pending.action === 'issue' && action === 'recover') return undefined;
  if (pending.action === 'recover' && action === 'issue') {
    throw new CliValidationError(
      'A recovery of this account did not finish: it may have revoked every key and issued one that is not stored.',
      `Run \`${nextCommand(['recover', '--name', pending.name, ...requestFlags(pending)])}\` to finish it.`
    );
  }
  const expired = Date.now() - Date.parse(pending.createdAt) > PENDING_KEY_REQUEST_MAX_AGE_MS;
  if (expired && action === 'recover') return undefined;
  if (expired) {
    await updateAgentAccount({ expect: state, unset: ['keyRequestPending'] }, options.writeOptions);
    throw new CliError(
      `A key request of this profile ("${pending.name}") started at ${pending.createdAt} did not finish, and the API keeps a request's record for 24 hours only.`,
      {
        code: 'CONFLICT',
        suggestion: `That request may have issued a key that nobody holds. List the keys with \`${nextCommand('keys list')}\` and revoke any you do not hold with \`${nextCommand('keys revoke <keyId>')}\`, or replace every key with \`${nextCommand(RECOVER)}\`. The unfinished request is dropped, so the next command starts afresh.`,
        actionsOverride: [],
      }
    );
  }
  if (
    pending.name !== body.name ||
    !sameScopes(pending.scopes, body.scopes) ||
    pending.webhookUrl !== body.webhookUrl
  ) {
    throw new CliValidationError(
      `An earlier key request of this profile ("${pending.name}", ${pending.scopes === undefined ? 'the default scopes' : pending.scopes.join(',')}${pending.webhookUrl === undefined ? '' : `, webhooks to ${pending.webhookUrl}`}) did not finish.`,
      `Re-run the command with ${['--name', pending.name, ...requestFlags(pending)].map(shellQuote).join(' ')} to finish it, or run \`${nextCommand(RECOVER)}\`.`
    );
  }
  return { ...state, keyRequestPending: pending };
}

/** The flags that repeat a pending request's scopes and webhook URL. */
function requestFlags(pending: KeyRequestPending): string[] {
  return [
    ...(pending.scopes === undefined ? [] : ['--scopes', pending.scopes.join(',')]),
    ...(pending.webhookUrl === undefined ? [] : ['--webhook-url', pending.webhookUrl]),
  ];
}

/** The API compares scopes as a set: the order they were passed in does not matter. */
function sameScopes(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const sorted = [...b].sort();
  return a.length === b.length && [...a].sort().every((scope, i) => scope === sorted[i]);
}

function replayedTwice(signupId: string): CliError {
  return new CliError(
    'The API answered two requests in a row from earlier ones; no key was issued.',
    {
      code: 'CONFLICT',
      suggestion: `List the account's keys with \`${nextCommand('keys list')}\` and re-run the command. If it happens again, contact ${SUPPORT_EMAIL} with the sign-up id ${signupId}.`,
    }
  );
}

/** The CONFLICT of an account that could not be created; the profile keeps its id and secret. */
export function provisioningFailedError(signupId: string, cause?: unknown): CliError {
  return new CliError('The agent account could not be created.', {
    code: 'CONFLICT',
    suggestion: `Do not retry: contact ${SUPPORT_EMAIL} with the sign-up id ${signupId}, and never share the account secret. The profile keeps the sign-up id and the account secret.`,
    actionsOverride: [],
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * Map an error of the account-secret routes. The envelope `code` is the one
 * `toCliError` gives; the advice names what to do about this account. A
 * `403` (a suspended account, a refused sign-up location) keeps
 * `toCliError`'s `FORBIDDEN` advice and action. No part of the secret is in
 * any SDK message, so none reaches the envelope.
 */
export function toAgentAccountCliError(
  cause: unknown,
  context: { readonly signupId?: string | undefined }
): CliError {
  const mapped = toCliError(cause);
  if (!(cause instanceof KashError)) return mapped;
  const withAdvice = (suggestion: string, code: string = mapped.code): CliError =>
    new CliError(mapped.message, {
      code,
      exitCode: mapped.exitCode,
      suggestion,
      ...(mapped.requestId === undefined ? {} : { requestId: mapped.requestId }),
      ...(mapped.retryAfterMs === undefined ? {} : { retryAfterMs: mapped.retryAfterMs }),
      actionsOverride: [],
      cause,
    });

  switch (cause.code) {
    case 'TERMS_VERSION_MISMATCH': {
      const current = cause.extensions?.['currentTermsVersion'];
      const named = typeof current === 'string' ? current : undefined;
      return withAdvice(
        named === undefined
          ? `Read the current Terms of Use at ${TERMS_URL}; if your operator accepts them, re-run with --accept-terms <their version>.`
          : `The current Terms of Use version is ${named}. Read them at ${TERMS_URL}; if your operator accepts them, re-run with --accept-terms ${named}.`,
        'INVALID_INPUT'
      );
    }
    case 'ACCOUNT_PROVISIONING_FAILED':
      return context.signupId === undefined
        ? withAdvice(`Contact ${SUPPORT_EMAIL}.`)
        : provisioningFailedError(context.signupId, cause);
    case 'ACCOUNT_SIGNUP_NOT_FOUND':
      return withAdvice(
        "No account on this API host matches the profile's sign-up id and account secret. Check --profile and --base-url: an account lives on the host it signed up on."
      );
    case 'ACTIVE_KEY_LIMIT_REACHED':
      return withAdvice(
        `The account holds as many active keys as it may (5). Revoke one with \`${nextCommand('keys revoke <keyId>')}\` (see \`${nextCommand('keys list')}\`), or run \`${nextCommand(RECOVER)}\`.`
      );
    case 'SDK_POLL_TIMEOUT':
      return withAdvice(
        'The account is still being created. Re-run the same command later: it resumes where it stopped.'
      );
    default:
      return mapped;
  }
}
