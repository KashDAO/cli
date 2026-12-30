/**
 * Rotate a profile's agent account secret: the new secret is
 * generated here, stored in the profile's account file before it is sent,
 * and made the profile's secret only once the API has confirmed the
 * rotation. Every write is a compare-and-swap on the account
 * (`updateAgentAccount`), so a run never overwrites what another `kash`
 * process stored meanwhile.
 *
 * Once the API commits a rotation the old secret stops opening the account,
 * so the order matters:
 *
 *   1. store `secretRotationPending` (the new secret and the
 *      `Idempotency-Key`), keeping the current secret;
 *   2. send the rotation with both;
 *   3. ask the API whether the new secret opens the account;
 *   4. once it does, store it as `accountSecret` and clear the pending
 *      rotation, in one write.
 *
 * **Neither secret is deleted in doubt.** A crash, a lost answer or a
 * refusal of a repeat leaves both in the file, and a re-run repeats the same
 * request, which the API answers from its record for 24 hours. The old
 * secret goes only once the new one opens the account. The new one goes only
 * when the API refused the first attempt of a rotation this run started, or
 * when, after the record is gone, the old one opens the account and the new
 * one does not. Should both seem to open it, both stay.
 *
 * To ask which secret opens the account, the command revokes a key id that
 * does not exist: `404 RESOURCE_NOT_FOUND` for a secret that opens it, `404
 * ACCOUNT_SIGNUP_NOT_FOUND` for one that does not. Only the API's own code
 * counts, never a bare 404 of something in front of it. No secret is ever
 * printed.
 */

import { randomUUID } from 'node:crypto';

import { KashError, KashValidationError } from '@kashdao/sdk';
import { generateAccountSecret } from '@kashdao/sdk/accounts';

import { CliError, causeMessage } from '../errors.js';

import { failureCode, toAgentAccountCliError } from './agent-account.js';
import { ConfigChangedError, updateAgentAccount } from './config-store.js';
import { nextCommand } from './next-command.js';
import { log } from './output.js';

import type { AgentAccountSnapshot, SecretRotationPending } from './agent-account-store.js';
import type { AgentAccount, profileWriteOptions } from './agent-account.js';

/**
 * How old a pending rotation may be and still be repeated. The API keeps a
 * rotation's record for 24 hours; the hour of margin covers clock skew.
 */
export const PENDING_ROTATION_MAX_AGE_MS = 23 * 60 * 60 * 1000;

/** What {@link rotateAccountSecret} did. */
export type SecretRotationResult = {
  /** When the API rotated the secret; `null` when this run found it already rotated. */
  readonly rotatedAt: string | null;
  /** Whether this run finished a rotation an earlier run started. */
  readonly resumed: boolean;
};

type WriteOptions = ReturnType<typeof profileWriteOptions>;

/** The account with the pending rotation a request is sent under. */
type PendingState = AgentAccountSnapshot & {
  readonly accountSecret: string;
  readonly secretRotationPending: SecretRotationPending;
};

/**
 * Rotate the account secret of `account`, or finish a rotation an earlier
 * run left pending. Refused while a sign-up or a key request of the profile
 * has not finished: either is repeated with the current secret.
 */
export async function rotateAccountSecret(
  account: AgentAccount,
  writeOptions: WriteOptions
): Promise<SecretRotationResult> {
  if (account.state.signupPending !== undefined || account.state.keyRequestPending !== undefined) {
    throw new CliError(
      'A sign-up or key request of this profile did not finish, and it is repeated with the current account secret.',
      {
        code: 'CONFLICT',
        suggestion:
          'Finish it first: re-run the sign-up, key or recovery command as it was run. Then rotate.',
        actionsOverride: [],
      }
    );
  }
  const existing = pendingOf(account.state, account.accountSecret);
  if (existing !== undefined) {
    const fresh =
      Date.now() - Date.parse(existing.secretRotationPending.createdAt) <=
      PENDING_ROTATION_MAX_AGE_MS;
    if (fresh) return { ...(await finish(account, existing, writeOptions)), resumed: true };
    // The API's record of it is gone: ask which secret opens the account.
    const newOpens = await opensAccount(account, existing.secretRotationPending.newAccountSecret);
    const oldOpens = await opensAccount(account, existing.accountSecret);
    if (newOpens === oldOpens) {
      throw keptBothError(
        `${newOpens ? 'Both' : 'Neither'} the account secret ${newOpens ? 'and' : 'nor'} the one a rotation left pending ${newOpens ? 'seem to open' : 'opens'} the account.`
      );
    }
    if (newOpens) {
      await adopt(existing, writeOptions);
      return { rotatedAt: null, resumed: true };
    }
    const cleared = await clear(existing, writeOptions);
    return {
      ...(await start(account, cleared, writeOptions)),
      resumed: false,
    };
  }
  return { ...(await start(account, account.state, writeOptions)), resumed: false };
}

function pendingOf(state: AgentAccountSnapshot, accountSecret: string): PendingState | undefined {
  const pending = state.secretRotationPending;
  return pending === undefined
    ? undefined
    : { ...state, accountSecret, secretRotationPending: pending };
}

/** Store a new pending rotation, expecting the account as `expected`. */
async function store(
  expected: AgentAccountSnapshot,
  writeOptions: WriteOptions
): Promise<PendingState> {
  const secretRotationPending: SecretRotationPending = {
    idempotencyKey: randomUUID(),
    newAccountSecret: generateAccountSecret(),
    createdAt: new Date().toISOString(),
  };
  const { account } = await updateAgentAccount(
    { expect: expected, set: { secretRotationPending } },
    writeOptions
  );
  if (account.accountSecret === undefined) {
    throw new CliError('The profile lost its account secret while the rotation was stored.', {
      code: 'CONFLICT',
      actionsOverride: [],
    });
  }
  return { ...account, accountSecret: account.accountSecret, secretRotationPending };
}

type Rotated = Pick<SecretRotationResult, 'rotatedAt'>;

/**
 * Start a new rotation. Only here may a refusal drop the new secret, and only
 * one that answered the first attempt: nothing else was ever sent with it.
 */
async function start(
  account: AgentAccount,
  state: AgentAccountSnapshot,
  writeOptions: WriteOptions
): Promise<Rotated> {
  const pending = await store(state, writeOptions);
  try {
    return await send(account, pending, writeOptions);
  } catch (cause) {
    if (!provesNothingRotated(cause)) throw keptBoth(cause);
    await forget(pending, writeOptions);
    throw cause;
  }
}

/** Finish a rotation an earlier run sent. No refusal says what that run did, so both secrets stay. */
async function finish(
  account: AgentAccount,
  pending: PendingState,
  writeOptions: WriteOptions
): Promise<Rotated> {
  try {
    return await send(account, pending, writeOptions);
  } catch (cause) {
    throw keptBoth(cause);
  }
}

/** Send the pending rotation, and make its secret the account's once it opens the account. */
async function send(
  account: AgentAccount,
  pending: PendingState,
  writeOptions: WriteOptions
): Promise<Rotated> {
  const { idempotencyKey, newAccountSecret } = pending.secretRotationPending;
  let rotatedAt: string | null;
  try {
    const result = await account.client.accounts.rotateSecret(
      account.signupId,
      { accountSecret: pending.accountSecret, newAccountSecret },
      { idempotencyKey }
    );
    rotatedAt = result.rotatedAt;
  } catch (cause) {
    // The current secret does not open the account: an earlier request whose
    // answer is gone may have rotated it to the new one.
    if (!isSignupNotFound(cause) || !(await opensAccount(account, newAccountSecret))) throw cause;
    await adopt(pending, writeOptions);
    return { rotatedAt: null };
  }
  if (!(await opensAccount(account, newAccountSecret))) {
    throw keptBothError(
      'The API says the account secret was rotated, but the new one does not open the account.'
    );
  }
  await adopt(pending, writeOptions);
  return { rotatedAt };
}

const finishRotation = (): string => nextCommand('account rotate-secret');

const keptBothAdvice = (): string =>
  `The profile keeps both the old and the new account secret. Run \`${finishRotation()}\`: it finishes this rotation, or finds which secret opens the account. Until then do not delete the profile's account file.`;

function keptBothError(message: string, cause?: unknown): CliError {
  return new CliError(message, {
    code: 'CONFLICT',
    recoverable: true,
    suggestion: keptBothAdvice(),
    actionsOverride: [
      {
        type: 'run_command',
        command: finishRotation(),
        description: 'Finish the rotation.',
      },
    ],
    cause,
  });
}

/** A failure that leaves the rotation pending, saying that both secrets are kept. */
function keptBoth(cause: unknown): CliError {
  if (cause instanceof CliError) return cause;
  const mapped = toAgentAccountCliError(cause, {});
  return mapped.with({
    recoverable: true,
    suggestion: [mapped.suggestion, keptBothAdvice()].filter(Boolean).join(' '),
  });
}

/** Make the pending secret the account's, in one write that clears the pending rotation. */
async function adopt(pending: PendingState, writeOptions: WriteOptions): Promise<void> {
  try {
    await updateAgentAccount(
      {
        expect: pending,
        set: { accountSecret: pending.secretRotationPending.newAccountSecret },
        unset: ['secretRotationPending'],
      },
      writeOptions
    );
  } catch (cause) {
    if (!(cause instanceof ConfigChangedError)) throw cause;
    throw new CliError(
      `The account secret was rotated, but another kash process changed the agent account of profile "${writeOptions.profile}" before this run could store it.`,
      {
        code: 'CONFLICT',
        recoverable: true,
        suggestion: `Run \`${finishRotation()}\`: while the new secret is still in the profile as a pending rotation, it is stored.`,
        actionsOverride: [],
        cause,
      }
    );
  }
}

/** Clear the pending rotation this run stored or read; one another process stored since stays. */
async function clear(
  pending: PendingState,
  writeOptions: WriteOptions
): Promise<AgentAccountSnapshot> {
  const { account } = await updateAgentAccount(
    { expect: pending, unset: ['secretRotationPending'] },
    writeOptions
  );
  return account;
}

/**
 * Clear a pending rotation that rotated nothing, before its refusal is
 * thrown. A failure to clear it is a warning: the refusal stays the error,
 * and a pending rotation left behind is only repeated, or checked, next run.
 */
async function forget(pending: PendingState, writeOptions: WriteOptions): Promise<void> {
  try {
    await clear(pending, writeOptions);
  } catch (cause) {
    log.warn(
      `Could not clear the refused rotation from the profile (${failureCode(cause)}); the next rotation of the account secret checks it first.`
    );
  }
}

/**
 * Whether `secret` opens the account now, asked without changing anything:
 * the revoke of a key id that does not exist is `404 RESOURCE_NOT_FOUND`
 * once the secret passed, and `404 ACCOUNT_SIGNUP_NOT_FOUND` when it did
 * not. Any other answer decides nothing, so both secrets are kept. Nor does
 * a 404 without a code of the API's: the SDK names that `RESOURCE_NOT_FOUND`
 * after its status, and leaves its outcome unknown.
 */
async function opensAccount(account: AgentAccount, secret: string): Promise<boolean> {
  try {
    await account.client.accounts.revokeKey(account.signupId, randomUUID(), {
      accountSecret: secret,
    });
  } catch (cause) {
    if (isSignupNotFound(cause)) return false;
    if (
      cause instanceof KashError &&
      cause.code === 'RESOURCE_NOT_FOUND' &&
      !cause.outcomeUnknown
    ) {
      return true;
    }
    throw keptBothError(
      `Which secret opens the account could not be checked: ${causeMessage(cause)}`,
      cause
    );
  }
  // A key with a random id was revoked: impossible, so nothing can be concluded.
  throw keptBothError('The API answered a check of the account secret unexpectedly.');
}

function isSignupNotFound(cause: unknown): boolean {
  return cause instanceof KashError && cause.code === 'ACCOUNT_SIGNUP_NOT_FOUND';
}

/**
 * Whether an error of a rotation this run started shows that nothing
 * rotated: the SDK refused it before sending, or the API refused its first
 * attempt before its write (`400`, `403`, `404`, `409` while the account is
 * not active, `422`). Every other answer (a refusal that followed a lost
 * attempt, a `409` of the idempotency record, a `429`, a `5xx`, a timeout, a
 * lost connection) keeps the pending rotation.
 */
function provesNothingRotated(cause: unknown): boolean {
  if (!(cause instanceof KashError) || cause.outcomeUnknown) return false;
  const status = cause.statusCode;
  if (status === undefined) {
    return cause instanceof KashValidationError && cause.context === undefined;
  }
  if (status === 409) {
    return cause.code === 'ACCOUNT_PROVISIONING' || cause.code === 'ACCOUNT_PROVISIONING_FAILED';
  }
  return status === 400 || status === 403 || status === 404 || status === 422;
}
