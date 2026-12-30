/**
 * `kash signup`: create an agent account and store its first API key.
 *
 * The account is owned by its account secret, which this command generates
 * and keeps in the profile's account file (mode 0600), and never prints. In
 * order:
 *
 *   1. Refuse a base URL nobody chose: sign-up creates a real account, so it
 *      never defaults to production.
 *   2. Refuse a profile that already holds a key, an account, or a secret
 *      with no sign-up (never overwrite a secret).
 *   3. Resume a sign-up the profile started, with its stored secret and
 *      `Idempotency-Key`; otherwise generate both and store them before the
 *      first request, so a lost answer never leaves an account whose secret
 *      nobody holds.
 *   4. Sign up, then store the sign-up id.
 *
 * Every write expects the account as this run last read or wrote it
 * (`updateAgentAccount`): when another `kash` process wrote it since, nothing
 * is written and the command is refused (CONFLICT), so no secret, sign-up or
 * pending request is overwritten. A resumed run whose sign-up id another run
 * of the same sign-up already stored (the same id with the same secret)
 * goes on.
 *
 *   5. Issue the first key, waiting while the account is created, and store
 *      it. The issue's `Idempotency-Key` is stored before it is sent, so a
 *      crash before the key is stored resumes with the same key and the
 *      API's replay names the lost key; a replayed issue is revoked and
 *      issued once more.
 *
 * A profile that has the sign-up id and no key resumes at step 5. The
 * Terms version is always the caller's, because accepting the Terms is the
 * operator's decision: a `422` names the current version and nothing is
 * retried. The API checks the Terms version before it looks for a replay,
 * so a `422` to a sign-up sent before may follow one that created the
 * account: only a sign-up this run generated, answered on its first
 * attempt, is forgotten.
 */

import { randomUUID } from 'node:crypto';

import { KashError, PRODUCTION_BASE_URL, STAGING_BASE_URL } from '@kashdao/sdk';
import { generateAccountSecret } from '@kashdao/sdk/accounts';
import { Command } from 'commander';

import { CliConfigurationError, CliError, CliValidationError } from '../errors.js';
import {
  checkName,
  configFileOf,
  failureCode,
  finishKeyRequest,
  issueAgentKey,
  keyWaitSpinner,
  parseScopes,
  profileWriteOptions,
  provisioningFailedError,
  SUPPORT_EMAIL,
  TERMS_URL,
  toAgentAccountCliError,
} from '../utils/agent-account.js';
import { buildClient } from '../utils/client.js';
import { readProfileState, updateAgentAccount } from '../utils/config-store.js';
import { readGlobals } from '../utils/global-options.js';
import { nextCommand } from '../utils/next-command.js';
import { log, print, printJson, style } from '../utils/output.js';

import type { AgentAccountSnapshot, SignupPending } from '../utils/agent-account-store.js';
import type { CliConfig } from '../utils/config-file.js';
import type { IssuedAccountKey } from '@kashdao/sdk/accounts';

type SignupOptions = {
  acceptTerms?: string;
  name?: string;
  keyName?: string;
  scopes?: string;
};

const DEFAULT_KEY_NAME = 'kash-cli';

export const signupCommand = new Command('signup')
  .description(
    'Create an agent account and store its account secret and first API key in the profile.'
  )
  .option(
    '--accept-terms <YYYY-MM-DD>',
    `the Kash Terms of Use version your operator accepts (${TERMS_URL}); required`
  )
  .option('--name <label>', 'a label for the account, 1 to 80 characters')
  .option('--key-name <name>', `a label for the first API key (default "${DEFAULT_KEY_NAME}")`)
  .option('--scopes <a,b>', 'scopes of the first key, comma-separated (default: the agent scopes)')
  .addHelpText(
    'after',
    `
Sign-up needs an explicit API host: pass --base-url (or set KASH_BASE_URL)
to ${STAGING_BASE_URL} or ${PRODUCTION_BASE_URL}.

The account secret is stored in the profile file (mode 0600) and never
printed: whoever holds it controls the account, so back the file up. An
interrupted sign-up resumes when you re-run the same command.

Examples:
  $ kash signup --base-url ${STAGING_BASE_URL} --accept-terms 2025-06-01
  $ kash --profile agent signup --base-url ${STAGING_BASE_URL} --accept-terms 2025-06-01 --name "research agent"
  $ kash signup --base-url ${STAGING_BASE_URL} --accept-terms 2025-06-01 --json --quiet
`
  )
  .action(async (options: SignupOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const termsVersion = parseTermsVersion(options.acceptTerms);
    const name = options.name === undefined ? undefined : checkName(options.name, 'name');
    const keyName = checkName(options.keyName ?? DEFAULT_KEY_NAME, 'key-name');
    const scopes = parseScopes(options.scopes);

    let built;
    let stored: CliConfig;
    // What every write of this run expects: the account as last read or written.
    let state: AgentAccountSnapshot;
    try {
      built = await buildClient({ omitApiKey: true, globals });
      ({ stored, account: state } = await readProfileState({
        profile: built.config.profile,
        configPath: globals.configPath,
      }));
    } catch (cause) {
      throw toAgentAccountCliError(cause, {});
    }
    const { client, config } = built;
    const baseUrl = globals.baseUrl ?? config.baseUrl;
    const writeOptions = profileWriteOptions(config, globals);
    const configFile = configFileOf(globals);

    // 1. Never a production account by accident.
    if (config.sources.baseUrl === 'default' && globals.baseUrl === undefined) {
      throw new CliConfigurationError(
        'Sign-up creates a real account: choose its API host.',
        `Pass --base-url ${STAGING_BASE_URL} (staging) or --base-url ${PRODUCTION_BASE_URL} (production), or set KASH_BASE_URL.`
      );
    }

    // 2. One account per profile, and no key that would shadow it.
    assertProfileFree(stored, config.profile, config.sources.apiKey === 'env');
    const started = stored.signupPending !== undefined || stored.signupId !== undefined;
    if (started && stored.baseUrl !== undefined && stored.baseUrl !== baseUrl) {
      throw new CliConfigurationError(
        `Profile "${config.profile}" signed up on ${stored.baseUrl}, not ${baseUrl}.`,
        'Re-run without --base-url (and without KASH_BASE_URL), or sign up in another --profile.'
      );
    }

    let signupId = stored.signupId;
    let accountSecret = stored.accountSecret;
    if (signupId === undefined) {
      // 3. Resume the stored sign-up, or store a new one before sending.
      let pending: SignupPending;
      let resumed: boolean;
      if (stored.signupPending !== undefined && accountSecret !== undefined) {
        pending = stored.signupPending;
        resumed = true;
        assertResumable(pending, { termsVersion, name, profile: config.profile });
      } else {
        if (accountSecret !== undefined) {
          throw new CliConfigurationError(
            `Profile "${config.profile}" holds an account secret with no sign-up.`,
            `Sign up in another --profile. The secret in ${config.accountFile} is kept: back it up before you change that file.`
          );
        }
        accountSecret = generateAccountSecret();
        pending = {
          idempotencyKey: randomUUID(),
          termsVersion,
          ...(name === undefined ? {} : { name }),
        };
        resumed = false;
        try {
          ({ account: state } = await updateAgentAccount(
            {
              expect: state,
              // The profile must still hold no key: step 2 checked it.
              expectProfile: { apiKey: stored.apiKey },
              set: { accountSecret, signupPending: pending },
              profile: { baseUrl },
            },
            writeOptions
          ));
        } catch (cause) {
          throw toAgentAccountCliError(cause, {});
        }
      }

      // 4. Sign up, then store the sign-up id.
      let signup;
      try {
        signup = await client.accounts.signUp(
          { termsVersion, accountSecret, ...(name === undefined ? {} : { name }) },
          { idempotencyKey: pending.idempotencyKey }
        );
      } catch (cause) {
        throw await signupRefusal(cause, { pending, resumed, termsVersion, state, writeOptions });
      }
      signupId = signup.signupId;
      try {
        // The id belongs with the secret it was signed up with, and no other.
        ({ account: state } = await updateAgentAccount(
          { expect: state, set: { signupId }, unset: ['signupPending'] },
          writeOptions
        ));
      } catch (cause) {
        throw toAgentAccountCliError(cause, { signupId });
      }
      if (signup.status === 'provisioning_failed') throw provisioningFailedError(signupId);
    }
    if (accountSecret === undefined) {
      // The schema refuses a sign-up id without its secret; this is unreachable.
      throw new CliConfigurationError(
        `Profile "${config.profile}" holds a sign-up id without its account secret.`
      );
    }

    // 5. Issue the first key and store it.
    let key: IssuedAccountKey;
    const spinner = keyWaitSpinner(globals.json);
    try {
      const issued = await issueAgentKey(
        { client, config, signupId, accountSecret, state },
        { name: keyName, scopes },
        { writeOptions, onWait: spinner.onWait }
      );
      key = issued.key;
      // Step 2 checked the profile holds no key: never write over one stored since.
      await finishKeyRequest(issued, writeOptions, {
        profile: { apiKey: key.key },
        expectApiKey: undefined,
      });
    } catch (cause) {
      throw toAgentAccountCliError(cause, { signupId });
    } finally {
      spinner.stop();
    }
    // 6. Print the account, never the key or the secret: output is logged,
    // piped and shared, and either one would hand over the account.
    if (globals.json) {
      printJson({
        signupId,
        // A key is issued only to an active account.
        status: 'active',
        profile: config.profile,
        configFile,
        accountFile: config.accountFile,
        key: { id: key.id, prefix: key.prefix, scopes: key.scopes },
        secretStored: true,
      });
      return;
    }
    log.success('The agent account is ready.');
    print(`  ${style.dim('Sign-up id  ')} ${signupId}`);
    print(`  ${style.dim('Profile     ')} ${config.profile}`);
    print(`  ${style.dim('Config file ')} ${configFile}`);
    print(`  ${style.dim('Account file')} ${config.accountFile}`);
    print(`  ${style.dim('API key     ')} ${key.prefix}… (stored in the profile)`);
    print(`  ${style.dim('Scopes      ')} ${key.scopes.join(', ')}`);
    log.warn(
      `The account secret is stored in ${config.accountFile} (0600); whoever holds it controls the account: back it up.`
    );
    log.info(`Next, see its deposit address and fund it with USDC: ${nextCommand('account show')}`);
  });

/** `--accept-terms` is required and must be a real `YYYY-MM-DD` date. */
function parseTermsVersion(raw: string | undefined): string {
  if (raw === undefined || !isCalendarDate(raw)) {
    throw new CliValidationError(
      '--accept-terms <YYYY-MM-DD> is required: the Terms of Use version your operator accepts.',
      `Read the Terms of Use at ${TERMS_URL} and pass the version your operator accepts.`,
      'accept-terms'
    );
  }
  return raw;
}

/** A `YYYY-MM-DD` string naming a real day (no 2025-13-01, no 2025-02-30). */
function isCalendarDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const day = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(raw);
}

/**
 * Refuse a profile that holds a key and no account, an account that already
 * has its key, or a run whose `KASH_API_KEY` would shadow the key stored here.
 */
function assertProfileFree(stored: CliConfig, profile: string, envKey: boolean): void {
  if (envKey) {
    throw new CliConfigurationError(
      'KASH_API_KEY is set: it would override the API key sign-up stores in the profile.',
      'Unset KASH_API_KEY for this command and the ones that use the new account.'
    );
  }
  if (stored.apiKey !== undefined && stored.signupId === undefined) {
    throw new CliConfigurationError(
      `Profile "${profile}" already holds an API key.`,
      'Sign up in another profile: use another --profile.'
    );
  }
  if (stored.apiKey !== undefined && stored.signupId !== undefined) {
    throw new CliConfigurationError(
      `Profile "${profile}" already holds agent account ${stored.signupId} and its key.`,
      `Use another --profile for a new account. To replace a lost key, run \`${nextCommand('recover --name <name>', { profile })}\`.`
    );
  }
}

/**
 * Refuse a resume whose options differ from the stored sign-up. The Terms
 * version may be the one first sent, or the current one a `422` named
 * since; `--name` must be the same.
 */
function assertResumable(
  pending: SignupPending,
  run: {
    readonly termsVersion: string;
    readonly name: string | undefined;
    readonly profile: string;
  }
): void {
  const versions = [
    pending.termsVersion,
    ...(pending.retryTermsVersion === undefined ? [] : [pending.retryTermsVersion]),
  ];
  if (versions.includes(run.termsVersion) && pending.name === run.name) return;
  throw new CliValidationError(
    `Profile "${run.profile}" has a sign-up in progress that accepted Terms ${pending.termsVersion}` +
      `${pending.name === undefined ? ' with no --name' : ` with --name "${pending.name}"`}.`,
    `Re-run with --accept-terms ${versions.join(' or --accept-terms ')} and the same --name to resume it, or sign up in another --profile.`,
    versions.includes(run.termsVersion) ? 'name' : 'accept-terms'
  );
}

function errorCodeOf(cause: unknown): string | undefined {
  return cause instanceof KashError ? cause.code : undefined;
}

/**
 * The error to throw for a refused sign-up, after recording what the
 * refusal means for the stored one.
 *
 * A `422 TERMS_VERSION_MISMATCH` created nothing only when this run
 * generated the sign-up and the `422` answered its first attempt: then the
 * stored sign-up is dropped, and the next run starts afresh with the
 * version the operator accepts. Otherwise an earlier request with this
 * `Idempotency-Key` may have created the account, so the secret and the
 * sign-up are kept, and the current version the `422` named is recorded as
 * one a re-run may send with the same key.
 *
 * A `409 IDEMPOTENCY_KEY_CONFLICT` to a re-run with that current version
 * means the earlier request did create the account, under the version first
 * sent: only Kash support can name its sign-up id.
 */
async function signupRefusal(
  cause: unknown,
  context: {
    readonly pending: SignupPending;
    readonly resumed: boolean;
    readonly termsVersion: string;
    /** The account as this run stored it before the sign-up was sent. */
    readonly state: AgentAccountSnapshot;
    readonly writeOptions: ReturnType<typeof profileWriteOptions>;
  }
): Promise<CliError> {
  const mapped = toAgentAccountCliError(cause, {});
  const { pending, state, writeOptions } = context;
  const code = errorCodeOf(cause);
  if (code === 'TERMS_VERSION_MISMATCH') {
    const firstAttempt =
      cause instanceof KashError && cause.context?.attempt === 1 && !cause.outcomeUnknown;
    if (!context.resumed && firstAttempt) {
      await forgetRefusedSignup(state, writeOptions);
      return mapped;
    }
    const named = (cause as KashError).extensions?.['currentTermsVersion'];
    const current = typeof named === 'string' && TERMS_VERSION.test(named) ? named : undefined;
    await keepRefusedSignup(state, pending, current, writeOptions);
    return new CliError(mapped.message, {
      code: mapped.code,
      exitCode: mapped.exitCode,
      ...(mapped.requestId === undefined ? {} : { requestId: mapped.requestId }),
      actionsOverride: [],
      cause,
      suggestion: resumedTermsAdvice(pending.termsVersion, current),
    });
  }
  if (
    code === 'IDEMPOTENCY_KEY_CONFLICT' &&
    context.resumed &&
    context.termsVersion !== pending.termsVersion
  ) {
    return new CliError(
      'An earlier request of this sign-up created the account, with another Terms version.',
      {
        code: 'CONFLICT',
        exitCode: mapped.exitCode,
        ...(mapped.requestId === undefined ? {} : { requestId: mapped.requestId }),
        actionsOverride: [],
        cause,
        suggestion: `Do not retry and do not change the profile: it keeps the account secret. Contact ${SUPPORT_EMAIL} with the sign-up's Idempotency-Key ${pending.idempotencyKey} (it is not a credential), and never share the account secret.`,
      }
    );
  }
  return mapped;
}

/** A `YYYY-MM-DD` Terms version, as the API names the current one. */
const TERMS_VERSION = /^\d{4}-\d{2}-\d{2}$/;

/** The advice for a `422` to a sign-up that may already have created the account. */
function resumedTermsAdvice(first: string, current: string | undefined): string {
  const accept =
    current === undefined
      ? `Read the current Terms of Use at ${TERMS_URL}.`
      : `The current Terms of Use version is ${current}: read them at ${TERMS_URL}; if your operator accepts them, re-run with --accept-terms ${current} and the same --name.`;
  return [
    `This sign-up was sent before with Terms ${first} and may already have created the account, so the profile keeps its account secret and the sign-up.`,
    accept,
    `Re-running with --accept-terms ${first} works again only once Kash makes that version current. Do not sign up in another profile until this one is resolved.`,
  ].join(' ');
}

/**
 * Drop a sign-up this run generated and the API refused on its first
 * attempt: nothing was created. Only while the profile still holds that
 * sign-up and its secret: an account another process stored since is kept.
 * A failed cleanup does not hide the 422, which is what the caller acts on.
 */
async function forgetRefusedSignup(
  state: AgentAccountSnapshot,
  writeOptions: ReturnType<typeof profileWriteOptions>
): Promise<void> {
  try {
    await updateAgentAccount(
      { expect: state, unset: ['signupPending', 'accountSecret'] },
      writeOptions
    );
  } catch (cause) {
    log.warn(
      `Could not clear the refused sign-up from the profile (${failureCode(cause)}); re-run with the version it names, or use another --profile.`
    );
  }
}

/**
 * Keep a refused sign-up that may have created the account, recording the
 * current Terms version a re-run may send with its `Idempotency-Key`. A
 * failed write does not hide the 422: the sign-up stays as it was.
 */
async function keepRefusedSignup(
  state: AgentAccountSnapshot,
  pending: SignupPending,
  current: string | undefined,
  writeOptions: ReturnType<typeof profileWriteOptions>
): Promise<void> {
  const next: SignupPending = {
    idempotencyKey: pending.idempotencyKey,
    termsVersion: pending.termsVersion,
    ...(pending.name === undefined ? {} : { name: pending.name }),
    ...(current === undefined || current === pending.termsVersion
      ? {}
      : { retryTermsVersion: current }),
  };
  try {
    await updateAgentAccount({ expect: state, set: { signupPending: next } }, writeOptions);
  } catch (cause) {
    log.warn(
      `Could not record the current Terms version in the profile (${failureCode(cause)}); the sign-up is kept.`
    );
  }
}
