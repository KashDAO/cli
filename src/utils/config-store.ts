/**
 * Persistent CLI configuration with multi-profile support.
 *
 * The on-disk shape (v1+):
 *
 *   {
 *     "version": 1,
 *     "currentProfile": "default",
 *     "profiles": {
 *       "default": { "apiKey": "kash_live_…" },
 *       "test":    { "apiKey": "kash_test_…" }
 *     }
 *   }
 *
 * Flat-shape configs from earlier CLI versions are migrated transparently
 * on first read into a `default` profile, and fields earlier versions
 * stored that this version no longer has (`RETIRED_PROFILE_FIELDS`) are
 * dropped. The on-disk file is rewritten in the new
 * shape only on the next write — readers don't mutate state.
 *
 * Every write is atomic (a temp file at `0600`, flushed and renamed over
 * the file; `secure-write.ts`) and runs its read-modify-write under a lock
 * file (`file-lock.ts`), so a failed write leaves the previous file intact
 * and two `kash` processes writing at once both persist. The directory is
 * created with `0700`. Modes are best-effort: Windows and some network
 * filesystems ignore them.
 *
 * A profile's agent account (`signupId`, `accountSecret`, `signupPending`,
 * `keyRequestPending`, `secretRotationPending`) is kept in its own file beside this one
 * (`agent-account-store.ts`), so a CLI from before agent accounts can still
 * read this file. This module is the one store API: a profile read here
 * carries its account, and a write puts each field in its file. The account
 * comes from its file only: no environment variable and no `kash config
 * set` key carries it, and no command displays any character of the secret.
 *
 * Agent account state is written only by compare-and-swap. Every write
 * that can change an account file names the state it expects:
 * {@link updateAgentAccount} the profile's whole account
 * ({@link AgentAccountSnapshot}), {@link writeWholeFile} every profile,
 * {@link deleteConfig} and {@link deleteProfile} the account files they
 * delete. An account's snapshot carries its file's generation, a counter
 * every write of the file moves, so a change undone since the read (ABA)
 * still refuses. The store compares it under the config file's lock, which every
 * writer of either file holds, and for one profile under its account file's
 * lock too, taken after it, and refuses with {@link ConfigChangedError}
 * (CONFLICT, nothing written) when it no longer holds. There is no other
 * write path: {@link updateConfig} and {@link clearConfigField} take only
 * the config file's fields, refuse an account field at runtime, and type
 * one as `never`. So two `kash` processes never write over what the other
 * one just stored.
 *
 * Resolution order (highest precedence first). `--key-from`
 * (`key-source.ts`) names the only source of the key instead, and with
 * `profile` the address is the profile's own too: `KASH_BASE_URL` could
 * otherwise send a stored key to a host it was never stored for.
 *
 *   1. Environment variables: `KASH_API_KEY`, `KASH_BASE_URL`,
 *      `KASH_API_VERSION`. Always win.
 *   2. The active profile's fields.
 *   3. Built-in defaults (api.kash.bot/v1, the API version
 *      `@kashdao/sdk` pins).
 *
 * Active-profile resolution (highest precedence first):
 *
 *   1. Explicit `--profile <name>` flag (via `options.profile`).
 *   2. `KASH_PROFILE` env var.
 *   3. `currentProfile` field in the config file.
 *   4. `'default'`.
 *
 * Pinning env-var precedence makes CI runs predictable and lets a
 * human override a profile field without editing the file.
 */

import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { inferBaseUrlFromApiKey, PRODUCTION_BASE_URL, SDK_API_VERSION } from '@kashdao/sdk';

import { CliConfigurationError, CliError, CliValidationError } from '../errors.js';

import {
  AGENT_ACCOUNT_FIELDS,
  agentAccountDir,
  agentAccountFile,
  agentAccountFingerprint,
  hasAgentAccountState,
  listAgentAccountProfiles,
  pickAgentAccountState,
  readAgentAccount,
  readAgentAccountRecord,
  agentAccountSnapshot,
  assertNamesAFile,
  removeAgentAccount,
  removeAgentAccountDirIfEmpty,
  withAgentAccountLock,
  writeAgentAccount,
  type AgentAccountField,
  type AgentAccountRecord,
  type AgentAccountSnapshot,
  type AgentAccountState,
  type AgentAccountValues,
  type KeyRequestPending,
  type SecretRotationPending,
  type SignupPending,
} from './agent-account-store.js';
import {
  apiVersionSchema,
  cliConfigSchema,
  cliFileSchema,
  DEFAULT_PROFILE,
  isPlainObject,
  omitKey,
  readFileConfig,
  storedProfileSchema,
  writeFileConfig,
  type CliConfig,
  type CliFile,
  type StoredFile,
  type StoredProfile,
} from './config-file.js';
import { withFileLock } from './file-lock.js';
import { readKeyFile, type KeySource } from './key-source.js';
import { nextCommand } from './next-command.js';
import { errorCode } from './physical-path.js';
import { isProfileName, profileNameSchema } from './profile-name.js';
import { isCredentialName } from './scrub.js';

/** Filesystem layout for the config — exposed for tests to override `home`. */
export type ConfigPaths = {
  readonly home: string;
  readonly dir: string;
  readonly file: string;
};

export function resolveConfigPaths(home: string = homedir()): ConfigPaths {
  const dir = join(home, '.kash');
  return { home, dir, file: join(dir, 'config.json') };
}

/**
 * Resolve config paths with an optional explicit override path
 * (typically from the `--config` flag or `KASH_CONFIG` env var). The
 * explicit override sets the file directly and derives `dir`/`home`
 * from it for chmod-on-write.
 */
export function resolveConfigPathsForOverride(
  override: string | undefined,
  envOverride: string | undefined = process.env['KASH_CONFIG']
): ConfigPaths {
  const explicit = override ?? envOverride;
  if (explicit) {
    assertNamesAFile(explicit);
    const dir = dirname(explicit);
    return { home: dirname(dir), dir, file: explicit };
  }
  return resolveConfigPaths();
}

/** Default values applied when a field is missing from both file and env. */
export const DEFAULTS = {
  baseUrl: PRODUCTION_BASE_URL,
  /** The API version the bundled `@kashdao/sdk` was released against. */
  apiVersion: SDK_API_VERSION,
} as const;

export type ResolvedConfig = {
  readonly apiKey: string | undefined;
  readonly baseUrl: string;
  /** Public-API version sent on every request (`YYYY-MM-DD`). */
  readonly apiVersion: string;
  // ── Agent account (from its file only, never the environment) ──
  readonly signupId: string | undefined;
  /** Never display any part of this; use {@link agentAccountView}. */
  readonly accountSecret: string | undefined;
  readonly signupPending: SignupPending | undefined;
  readonly keyRequestPending: KeyRequestPending | undefined;
  /** Never display any part of its secret. */
  readonly secretRotationPending: SecretRotationPending | undefined;
  /** The profile's agent account file, whether or not it exists yet. */
  readonly accountFile: string;
  /**
   * The account file's generation as read (`agent-account-store.ts`): what
   * a write of this account expects ({@link agentAccountSnapshot}). Never shown.
   */
  readonly accountGeneration: number;
  // ── Meta ──────────────────────────────────────────────────────
  /** Active profile name. */
  readonly profile: string;
  /** Where each non-default value came from — useful for `kash config show`. */
  readonly sources: {
    /** `file` is the config file; `key-file` the one `--key-from` names. */
    readonly apiKey: 'env' | 'file' | 'key-file' | 'unset';
    readonly baseUrl: 'env' | 'file' | 'inferred' | 'default';
    readonly apiVersion: 'env' | 'file' | 'default';
    readonly profile: 'flag' | 'env' | 'file' | 'default';
  };
};

export type ReadConfigOptions = {
  /** Override which profile to read; takes precedence over env + file. */
  readonly profile?: string;
  /** Override the config file path; takes precedence over `KASH_CONFIG`. */
  readonly configPath?: string;
  /** The only source the API key may come from (`--key-from`). */
  readonly keyFrom?: KeySource | undefined;
};

/**
 * Read the config file and the active profile's agent account, and return
 * the profile merged with environment variables and defaults.
 */
export async function readConfig(opts: ReadConfigOptions = {}): Promise<ResolvedConfig> {
  const paths = resolveConfigPathsForOverride(opts.configPath);
  const file = await readFileConfig(paths);
  const { name, source } = activeProfile(paths, file, opts.profile);
  const account = await readAgentAccountRecord(paths.file, name);
  warnOnUnknownProfile(file, name, source, hasAgentAccountState(account.state));
  return mergeWithEnv(file.profiles[name] ?? {}, account, {
    profile: name,
    profileSource: source,
    accountFile: agentAccountFile(paths.file, name),
    keyFrom: opts.keyFrom,
    fileKey: await readKeyFile(opts.keyFrom),
  });
}

/** A profile as {@link readProfileState} reads it. */
export type ProfileState = {
  /** The profile's config-file fields and agent account, as the files hold them (no environment). */
  readonly stored: CliConfig;
  /** The profile's agent account at the generation read: what a write of it expects. */
  readonly account: AgentAccountSnapshot;
};

/**
 * Read one profile as stored, with its account's snapshot from the same
 * read, for a command that checks the profile and then writes its account
 * (`kash signup`). The environment does not apply: this is what the files
 * hold.
 */
export async function readProfileState(opts: {
  readonly profile: string;
  readonly configPath?: string | undefined;
}): Promise<ProfileState> {
  const paths = resolveConfigPathsForOverride(opts.configPath);
  const file = await readFileConfig(paths);
  validateProfileName(opts.profile, 'the command', profileExists(paths, file, opts.profile));
  const account = await readAgentAccountRecord(paths.file, opts.profile);
  return {
    stored: cliConfigSchema.parse({ ...(file.profiles[opts.profile] ?? {}), ...account.state }),
    account: agentAccountSnapshot(account.state, account.generation),
  };
}

/**
 * The profile a command acts on: explicit flag > `KASH_PROFILE` > file's
 * `currentProfile` (when present) > built-in `'default'`. Every read and
 * every write of "the active profile" resolves here, so no command can read
 * one profile and change another.
 *
 * Crucially, when the file persists `currentProfile: "default"`
 * (e.g. after `kash config use default`), source is `'file'` — not
 * `'default'`. That keeps the JSON contract honest: agents debugging
 * "why is my profile X?" need to know it came from a write, not a
 * fallback.
 */
function activeProfile(
  paths: ConfigPaths,
  file: StoredFile,
  flagOverride: string | undefined
): { name: string; source: 'flag' | 'env' | 'file' | 'default' } {
  if (flagOverride !== undefined) {
    validateProfileName(flagOverride, '--profile flag', profileExists(paths, file, flagOverride));
    return { name: flagOverride, source: 'flag' };
  }
  const env = process.env['KASH_PROFILE'];
  if (env !== undefined && env.length > 0) {
    validateProfileName(env, 'KASH_PROFILE environment variable', profileExists(paths, file, env));
    return { name: env, source: 'env' };
  }
  if (file.currentProfile !== undefined) {
    return { name: file.currentProfile, source: 'file' };
  }
  return { name: DEFAULT_PROFILE, source: 'default' };
}

/** Whether a profile of this name is stored: its fields, its account, or as the one last chosen. */
function profileExists(paths: ConfigPaths, file: StoredFile, name: string): boolean {
  return (
    Object.hasOwn(file.profiles, name) ||
    file.currentProfile === name ||
    (isProfileName(name) && existsSync(agentAccountFile(paths.file, name)))
  );
}

/**
 * Wrap `profileNameSchema.parse` so a malformed value surfaces as a
 * typed `CliConfigurationError` with a `check_input`-friendly
 * suggestion, instead of a raw `ZodError` that the top-level
 * boundary maps to `UNEXPECTED`.
 */
export function validateProfileName(value: string, source: string, exists: boolean): void {
  if (isCredentialName(value, exists)) {
    // Not repeated, and never stored: a key pasted where a name goes.
    throw new CliConfigurationError(
      `Profile name from ${source} is a key or a secret, or has the shape of one.`,
      `Choose a short name for the profile. Store its key with \`${nextCommand('auth set-key', { profile: '<name>' })}\`.`
    );
  }
  validateNameShape(value, source);
}

/** The error for a profile no stored one is called. `more` follows the known names. */
export function unknownProfileError(
  name: string,
  known: readonly string[],
  more = ''
): CliValidationError {
  const names = known.length === 0 ? '(none yet)' : known.join(', ');
  return new CliValidationError(
    `Profile "${name}" does not exist.`,
    `Known profiles: ${names}.${more}`,
    'profile'
  );
}

function validateNameShape(value: string, source: string): void {
  const result = profileNameSchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new CliConfigurationError(
      `Profile name from ${source} is invalid: ${issue?.message ?? 'validation failed'}.`,
      'Profile names accept letters, digits, underscore, dot, and dash; must be 1-64 characters.'
    );
  }
}

/**
 * It's not an error to ask for a profile that isn't in the file — env-only
 * setups (CI, agents) are normal. We surface this via the `sources.apiKey
 * === 'unset'` value if no env var fills the gap.
 *
 * BUT: when the missing profile was named via `KASH_PROFILE` or
 * `--profile`, an intentional env-only setup is the rare case and a typo
 * (e.g. `KASH_PROFILE=staing` vs `staging`) is the common case. The
 * operator otherwise sees an empty config + a confusing `AUTH_REQUIRED`
 * later. Nudge them on stderr (no JSON pollution, no behaviour change).
 * `KASH_QUIET=1` mutes the warning for CI. A profile that has only an agent
 * account is known.
 */
function warnOnUnknownProfile(
  file: StoredFile,
  profileName: string,
  profileSource: 'flag' | 'env' | 'file' | 'default',
  hasAccount: boolean
): void {
  if (
    file.profiles[profileName] === undefined &&
    !hasAccount &&
    (profileSource === 'env' || profileSource === 'flag') &&
    Object.keys(file.profiles).length > 0 &&
    !isTruthyEnv(process.env['KASH_QUIET'])
  ) {
    const known = Object.keys(file.profiles).sort().join(', ');
    const sourceLabel = profileSource === 'env' ? 'KASH_PROFILE' : '--profile';
    process.stderr.write(
      `\u26a0  Profile "${profileName}" (${sourceLabel}) is not in the config file. ` +
        `Known profiles: ${known}. ` +
        `Did you typo the name? (Set KASH_QUIET=1 to mute this warning.)\n`
    );
  }
}

/** Same truthy-env recognizer as `utils/global-options.ts:isTruthyEnv`. */
function isTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function mergeWithEnv(
  profile: StoredProfile,
  { state: account, generation }: AgentAccountRecord,
  meta: {
    readonly profile: string;
    readonly profileSource: 'flag' | 'env' | 'file' | 'default';
    readonly accountFile: string;
    readonly keyFrom: KeySource | undefined;
    /** The key in the file `keyFrom` names. */
    readonly fileKey: string | undefined;
  }
): ResolvedConfig {
  const { keyFrom, fileKey } = meta;
  // Each source is left out when `--key-from` names another one.
  const envApiKey =
    keyFrom === undefined || keyFrom === 'env' ? process.env['KASH_API_KEY'] : undefined;
  const profileKey = keyFrom === undefined || keyFrom === 'profile' ? profile.apiKey : undefined;
  const envBaseUrl = keyFrom === 'profile' ? undefined : process.env['KASH_BASE_URL'];
  const envApiVersionRaw = process.env['KASH_API_VERSION'];

  let envApiVersion: string | undefined;
  if (envApiVersionRaw !== undefined) {
    if (!apiVersionSchema.safeParse(envApiVersionRaw).success) {
      throw new CliConfigurationError(
        `KASH_API_VERSION is not a YYYY-MM-DD date: ${envApiVersionRaw}`,
        `Set KASH_API_VERSION to a dated API version such as ${DEFAULTS.apiVersion}, or unset it to use the default.`
      );
    }
    envApiVersion = envApiVersionRaw;
  }

  const apiKey = fileKey ?? envApiKey ?? profileKey;
  // Resolution order for `baseUrl`:
  //   1. KASH_BASE_URL env var       — always wins, but with `--key-from profile`
  //   2. profile.baseUrl             — explicit profile config
  //   3. inferred from apiKey prefix — kash_test_* → staging, kash_live_* → production
  //   4. DEFAULTS.baseUrl            — production (final fallback)
  //
  // Step 3 mirrors `@kashdao/sdk`'s `inferBaseUrlFromApiKey()` so the
  // CLI and the SDK route the same key to the same environment without
  // requiring the user to configure two places. Without this, a user
  // with only a `kash_test_*` key would hit the production host until
  // they remembered to also set `--base-url`.
  const baseUrl =
    envBaseUrl ?? profile.baseUrl ?? inferBaseUrlFromApiKey(apiKey) ?? DEFAULTS.baseUrl;
  const apiVersion = envApiVersion ?? profile.apiVersion ?? DEFAULTS.apiVersion;

  return {
    apiKey,
    baseUrl,
    apiVersion,
    signupId: account.signupId,
    accountSecret: account.accountSecret,
    signupPending: account.signupPending,
    keyRequestPending: account.keyRequestPending,
    secretRotationPending: account.secretRotationPending,
    accountFile: meta.accountFile,
    accountGeneration: generation,
    profile: meta.profile,
    sources: {
      apiKey: fileKey ? 'key-file' : envApiKey ? 'env' : profileKey ? 'file' : 'unset',
      baseUrl: envBaseUrl
        ? 'env'
        : profile.baseUrl
          ? 'file'
          : inferBaseUrlFromApiKey(apiKey)
            ? 'inferred'
            : 'default',
      apiVersion:
        envApiVersion !== undefined ? 'env' : profile.apiVersion !== undefined ? 'file' : 'default',
      profile: meta.profileSource,
    },
  };
}

/** The agent account fields of a profile, as a stored profile or a resolved config holds them. */
export type AgentAccountFields = AgentAccountState & {
  /** The account file; shown only when the profile holds a secret. */
  readonly accountFile?: string | undefined;
};

/** What a command may show about a profile's agent account. */
export type AgentAccountView = {
  readonly signupId: string | null;
  /** Whether a secret is stored. No character of it is ever shown. */
  readonly secretStored: boolean;
  readonly signupPending: boolean;
  /** The file holding the secret, to back up; `null` when none is stored. */
  readonly file: string | null;
};

/** The displayable view of a profile's agent account: the id, and whether a secret is stored. */
export function agentAccountView(profile: AgentAccountFields): AgentAccountView {
  const secretStored = profile.accountSecret !== undefined;
  return {
    signupId: profile.signupId ?? null,
    secretStored,
    signupPending: profile.signupPending !== undefined,
    file: secretStored ? (profile.accountFile ?? null) : null,
  };
}

export type WriteConfigOptions = {
  /** Profile to write to. Defaults to the active one ({@link activeProfile}). */
  readonly profile?: string;
  /** Override the config file path. */
  readonly configPath?: string;
};

/**
 * Result of {@link updateConfig} / {@link clearConfigField}. Carries
 * the resolved profile name so callers can render an accurate
 * "wrote to profile X" message instead of guessing — important for
 * the JSON contract that `kash auth set-key --json` ships, since
 * `--profile` may be unset and we want to report the actually-written
 * profile.
 */
export type UpdateConfigResult = {
  readonly profile: string;
  readonly stored: CliConfig;
};

/** A field the config file keeps for a profile: what {@link updateConfig} writes. */
export type ProfileField = keyof StoredProfile;

/**
 * A patch of the config file's fields. An agent account field is typed
 * `never`, so a patch that carries one is a type error even through a wider
 * type; {@link updateConfig} also refuses one at runtime.
 */
export type ProfilePatch = Partial<StoredProfile> & {
  readonly [F in AgentAccountField]?: never;
};

export type UpdateConfigOptions = WriteConfigOptions & {
  /** Config-file fields to remove from the profile in the same write as `patch`. */
  readonly unset?: readonly ProfileField[];
};

/**
 * The CONFLICT of a write whose expected state no longer holds: another
 * `kash` process changed `subject` after this command read it. Nothing was
 * written.
 */
export class ConfigChangedError extends CliError {
  constructor(subject: string) {
    super(
      `${subject} changed while this command ran: another kash process wrote it. Nothing was written.`,
      {
        code: 'CONFLICT',
        recoverable: true,
        suggestion: `Check the profile with \`${nextCommand('config show')}\` (and \`${nextCommand('config profiles')}\`), then re-run the command if it still applies.`,
        actionsOverride: [],
      }
    );
    this.name = 'ConfigChangedError';
  }
}

/**
 * Merge `patch` into the active (or named) profile's config-file fields and
 * remove the `unset` ones, under the config lock. Used by `auth set-key`,
 * `config set` and `setup`. It never writes an agent account field: those
 * go through {@link updateAgentAccount}, which names the state it expects.
 */
export async function updateConfig(
  patch: ProfilePatch,
  opts: UpdateConfigOptions = {}
): Promise<UpdateConfigResult> {
  refuseAccountFields('updateConfig', [...Object.keys(patch), ...(opts.unset ?? [])]);
  const result = await mutateProfile(opts, (current) => {
    let merged: Record<string, unknown> = { ...current, ...patch };
    for (const field of opts.unset ?? []) merged = omitKey(merged, field);
    return merged;
  });
  return configResult(result);
}

/** Wipe one config-file field from a profile (used by `auth logout`); no write when it is absent. */
export async function clearConfigField(
  field: ProfileField,
  opts: WriteConfigOptions = {}
): Promise<UpdateConfigResult> {
  refuseAccountFields('clearConfigField', [field]);
  const result = await mutateProfile(opts, (current) =>
    field in current ? omitKey(current, field) : undefined
  );
  return configResult(result);
}

/**
 * Refuse a field list that names an agent account field: a write without an
 * expected state. Unreachable through the types; this holds the rule for a
 * caller that widens them.
 */
function refuseAccountFields(writer: string, fields: readonly string[]): void {
  const named = fields.filter((field) =>
    (AGENT_ACCOUNT_FIELDS as readonly string[]).includes(field)
  );
  if (named.length === 0) return;
  throw new CliError(
    `${writer} cannot write the agent account fields ${named.join(', ')}: they are written only by compare-and-swap (updateAgentAccount).`,
    { code: 'UNEXPECTED', actionsOverride: [] }
  );
}

/** A write of a profile's agent account; see {@link updateAgentAccount}. */
export type AgentAccountWrite = {
  /** The profile's whole agent account, and its generation, as this command last read or wrote it. */
  readonly expect: AgentAccountSnapshot;
  /** Config-file fields this write also relies on: each named one must still hold this value. */
  readonly expectProfile?: { readonly [F in ProfileField]?: StoredProfile[F] | undefined };
  /** Account fields to set. */
  readonly set?: Partial<AgentAccountState>;
  /** Account fields to remove. */
  readonly unset?: readonly AgentAccountField[];
  /** Config-file fields of the profile to set in the same write. */
  readonly profile?: ProfilePatch;
};

/** What {@link updateAgentAccount} stored: the profile, and its account as it now is. */
export type AgentAccountWriteResult = UpdateConfigResult & {
  readonly account: AgentAccountSnapshot;
};

/**
 * Compare-and-swap a profile's agent account: the only write of an account
 * field. Under the config lock and then the account lock, the account file
 * must still be at the generation `expect` read (it moves on every write of
 * the file) and hold the values `expect` names, field by field (a pending
 * sign-up or key request by its whole record, its `Idempotency-Key`
 * included), and every field `expectProfile` names must hold. Then `set`,
 * `unset` and `profile` are written, the account at the next generation.
 * When it does not hold:
 *
 *   - if the write sets an account field, and the profile already holds
 *     exactly what this write would leave (`expect`'s values with the write
 *     applied, and the `profile` fields), another process made the
 *     identical change: nothing is written, and the result is that state,
 *     so a run that lost to an identical winner goes on (a resumed sign-up
 *     whose winner stored the same sign-up id with the same secret);
 *   - otherwise it refuses with {@link ConfigChangedError} and writes
 *     nothing. A write that only removes fields never takes the branch
 *     above: an account that again holds no pending request may have been
 *     through another request meanwhile, which its values cannot show and
 *     its generation does (ABA).
 *
 * The two files cannot change in one atomic step, so the order keeps every
 * crash safe: a write that adds agent account state lands before the config
 * file changes, and one that only removes it lands after. So a request's
 * `Idempotency-Key` is on disk before anything depends on it, and stays
 * until the key it protects is stored: a crash between the two writes
 * leaves a pending request whose resume revokes and replaces the key, never
 * a key that nobody holds.
 */
export async function updateAgentAccount(
  write: AgentAccountWrite,
  opts: WriteConfigOptions = {}
): Promise<AgentAccountWriteResult> {
  refuseAccountFields('updateAgentAccount (profile)', Object.keys(write.profile ?? {}));
  // Only the account fields and the generation: a wider object adds nothing.
  const expected = agentAccountSnapshot(write.expect, write.expect.generation);
  const target = applyAccountWrite(expected, write);
  const setsValues = AGENT_ACCOUNT_FIELDS.some((field) => write.set?.[field] !== undefined);
  const result = await mutateProfile(opts, (current, profileName, generation) => {
    const found = agentAccountSnapshot(current, generation);
    if (sameJson(found, expected) && profileHolds(current, write.expectProfile)) {
      return { ...omitAgentAccountFields(current), ...write.profile, ...target };
    }
    if (
      setsValues &&
      sameJson(found, { ...target, generation }) &&
      profileHolds(current, write.profile)
    ) {
      return undefined;
    }
    throw new ConfigChangedError(`The agent account of profile "${profileName}"`);
  });
  // Either written as `target`, or found holding exactly `target`: its values at the generation now.
  return {
    profile: result.profile,
    stored: result.stored,
    account: agentAccountSnapshot(target, result.generation),
  };
}

/** `expected`'s values with the write's `set` and `unset` applied; `unset` wins. */
function applyAccountWrite(
  expected: AgentAccountSnapshot,
  write: Pick<AgentAccountWrite, 'set' | 'unset'>
): AgentAccountValues {
  const field = <F extends AgentAccountField>(name: F): AgentAccountState[F] => {
    if (write.unset?.includes(name) === true) return undefined;
    if (write.set !== undefined && Object.hasOwn(write.set, name)) return write.set[name];
    return expected[name];
  };
  return {
    signupId: field('signupId'),
    accountSecret: field('accountSecret'),
    signupPending: field('signupPending'),
    keyRequestPending: field('keyRequestPending'),
    secretRotationPending: field('secretRotationPending'),
  };
}

/** Whether each config-file field `expected` names still holds that value. */
function profileHolds(
  current: CliConfig,
  expected: { readonly [F in ProfileField]?: StoredProfile[F] | undefined } | undefined
): boolean {
  if (expected === undefined) return true;
  return (Object.keys(expected) as ProfileField[]).every((field) =>
    sameJson(current[field], expected[field])
  );
}

/** What {@link mutateProfile} leaves: the profile, and its account file's generation now. */
type MutateResult = UpdateConfigResult & { readonly generation: number };

/**
 * The read-modify-write of one profile across its two files. `change`
 * returns the profile's next fields, or `undefined` to write nothing; it is
 * given the account file's generation as read. It runs under the config
 * file's lock and then the account file's.
 */
async function mutateProfile(
  opts: WriteConfigOptions,
  change: (
    current: CliConfig,
    profileName: string,
    generation: number
  ) => Record<string, unknown> | undefined
): Promise<MutateResult> {
  const paths = resolveConfigPathsForOverride(opts.configPath);
  return await withFileLock(paths.dir, paths.file, async () => {
    const file = await readFileConfig(paths);
    const { name: profileName } = activeProfile(paths, file, opts.profile);
    return await withAgentAccountLock(paths.file, profileName, async (record) => {
      const account = record.state;
      const storedProfile = file.profiles[profileName];
      const current = cliConfigSchema.parse({ ...(storedProfile ?? {}), ...account });
      const changed = change(current, profileName, record.generation);
      if (changed === undefined) {
        return { profile: profileName, stored: current, generation: record.generation };
      }
      const next = cliConfigSchema.parse(changed);
      const nextAccount = pickAgentAccountState(next);
      const nextProfile = storedProfileSchema.parse(omitAgentAccountFields(next));
      const accountChanged = !sameJson(account, nextAccount);
      const addsAccountState = AGENT_ACCOUNT_FIELDS.some(
        (field) => nextAccount[field] !== undefined && !sameJson(nextAccount[field], account[field])
      );
      let generation = record.generation;
      const writeAccount = async (): Promise<void> => {
        if (accountChanged) {
          generation = await writeAgentAccount(paths.file, profileName, record, nextAccount);
        }
      };
      if (addsAccountState) await writeAccount();
      // The profile is written even when only its account changed, so
      // `config profiles` lists every profile that holds an account.
      if (storedProfile === undefined || !sameJson(storedProfile, nextProfile)) {
        await writeFileConfig(paths, {
          ...file,
          profiles: { ...file.profiles, [profileName]: nextProfile },
        });
      }
      if (!addsAccountState) await writeAccount();
      return { profile: profileName, stored: next, generation };
    });
  });
}

/** The public result of a write of config-file fields: the account's generation is the store's. */
function configResult({ profile, stored }: MutateResult): UpdateConfigResult {
  return { profile, stored };
}

function omitAgentAccountFields(
  profile: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  let rest: Record<string, unknown> = { ...profile };
  for (const field of AGENT_ACCOUNT_FIELDS) rest = omitKey(rest, field);
  return rest;
}

/** Structural equality of two JSON values, with key order ignored. */
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => [key, canonical(value[key])])
  );
}

/** Every profile name: the config file's, and any that has only an agent account. */
async function allProfileNames(paths: ConfigPaths, file: StoredFile): Promise<string[]> {
  const accounts = await listAgentAccountProfiles(paths.file);
  return [...new Set([...Object.keys(file.profiles), ...accounts])].sort();
}

/** A profile's agent account file, as a command about to delete it confirms it. */
export type AgentAccountEntry = {
  readonly profile: string;
  readonly file: string;
  /** A digest of the file's bytes (`null` when it cannot be read), never its contents. */
  readonly fingerprint: string | null;
};

/**
 * Every profile that has an agent account file, with the file. Read from
 * the directory, not from the files' contents, so a file that cannot be
 * parsed is still counted: a command about to delete accounts treats each
 * one as holding a secret.
 */
export async function listAgentAccounts(
  opts: { configPath?: string } = {}
): Promise<readonly AgentAccountEntry[]> {
  return await agentAccountEntries(resolveConfigPathsForOverride(opts.configPath));
}

async function agentAccountEntries(paths: ConfigPaths): Promise<AgentAccountEntry[]> {
  const entries: AgentAccountEntry[] = [];
  for (const profile of await listAgentAccountProfiles(paths.file)) {
    const fingerprint = await agentAccountFingerprint(paths.file, profile);
    // Gone between the listing and the read: it holds nothing to lose.
    if (fingerprint === undefined) continue;
    entries.push({ profile, file: agentAccountFile(paths.file, profile), fingerprint });
  }
  return entries;
}

/** Whether two listings name the same account files with the same contents. */
function sameAgentAccounts(
  a: readonly AgentAccountEntry[],
  b: readonly AgentAccountEntry[]
): boolean {
  const key = (entries: readonly AgentAccountEntry[]): string[] =>
    entries.map((entry) => `${entry.profile}:${entry.fingerprint ?? 'unreadable'}`).sort();
  return isDeepStrictEqual(key(a), key(b));
}

/** The active profile and what chose it, and every profile name in the config file or holding an agent account. */
export async function listProfiles(opts: ReadConfigOptions = {}): Promise<{
  readonly current: string;
  readonly source: ResolvedConfig['sources']['profile'];
  readonly profiles: readonly string[];
}> {
  const paths = resolveConfigPathsForOverride(opts.configPath);
  const file = await readFileConfig(paths);
  const { name: current, source } = activeProfile(paths, file, opts.profile);
  return {
    current,
    source,
    profiles: await allProfileNames(paths, file),
  };
}

/** Set the file's `currentProfile` field. Validates the name; returns every profile name. */
export async function setCurrentProfile(
  name: string,
  opts: { configPath?: string } = {}
): Promise<{ readonly currentProfile: string; readonly profiles: readonly string[] }> {
  const paths = resolveConfigPathsForOverride(opts.configPath);
  return await withFileLock(paths.dir, paths.file, async () => {
    const file = await readFileConfig(paths);
    validateProfileName(name, 'the command line', profileExists(paths, file, name));
    const updated: StoredFile = { ...file, currentProfile: name };
    await writeFileConfig(paths, updated);
    return { currentProfile: name, profiles: await allProfileNames(paths, updated) };
  });
}

/**
 * Remove a named profile and its agent account. Refuses to remove the
 * profile last chosen and the one `KASH_PROFILE` selects. Returns the profiles left. The caller confirms the loss of
 * an account secret first (`secret-guard.ts`).
 *
 * `expect` is the profile's account file as the caller confirmed it
 * ({@link listAgentAccounts}; `undefined` when it had none). Under the
 * config file's lock the file must still be that one, with the same
 * contents, or nothing is deleted (CONFLICT).
 */
export async function deleteProfile(
  name: string,
  opts: { readonly configPath?: string; readonly expect: AgentAccountEntry | undefined }
): Promise<readonly string[]> {
  validateNameShape(name, 'the command line');
  const paths = resolveConfigPathsForOverride(opts.configPath);
  return await withFileLock(paths.dir, paths.file, async () => {
    const found = (await agentAccountEntries(paths)).filter((entry) => entry.profile === name);
    if (!sameAgentAccounts(found, opts.expect === undefined ? [] : [opts.expect])) {
      throw new ConfigChangedError(`The agent account of profile "${name}"`);
    }
    const file = await readFileConfig(paths);
    if (!profileExists(paths, file, name)) {
      validateProfileName(name, 'the command line', false);
      throw unknownProfileError(name, await allProfileNames(paths, file));
    }
    if (file.currentProfile === name) {
      throw new CliConfigurationError(
        `Cannot delete the active profile "${name}".`,
        `Switch to another profile first with \`${nextCommand('config use <name>')}\`.`
      );
    }
    if (activeProfile(paths, file, undefined).name === name) {
      throw new CliConfigurationError(
        `Cannot delete the active profile "${name}": KASH_PROFILE selects it.`,
        'Unset KASH_PROFILE, or set it to another profile, first.'
      );
    }
    const updated: StoredFile =
      name in file.profiles ? { ...file, profiles: omitKey(file.profiles, name) } : file;
    if (updated !== file) await writeFileConfig(paths, updated);
    await removeAgentAccount(paths.file, name);
    await removeAgentAccountDirIfEmpty(paths.file);
    return await allProfileNames(paths, updated);
  });
}

/**
 * Delete the config file and every agent account file beside it, under the
 * config file's lock. Used by `config reset`, which confirms the loss of
 * any account secret first. Only the account files are deleted: any other
 * file in the accounts directory is kept, and so is the directory then.
 */
export async function deleteConfig(opts: {
  readonly configPath?: string;
  /**
   * The account files as the caller confirmed them ({@link listAgentAccounts}).
   * Under the config file's lock they must still be exactly these, the very
   * files it deletes, or nothing is deleted (CONFLICT).
   */
  readonly expect: readonly AgentAccountEntry[];
}): Promise<void> {
  const paths = resolveConfigPathsForOverride(opts.configPath);
  if (!existsSync(paths.file) && !existsSync(agentAccountDir(paths.file))) return;
  await withFileLock(paths.dir, paths.file, async () => {
    const accounts = await agentAccountEntries(paths);
    if (!sameAgentAccounts(accounts, opts.expect)) {
      throw new ConfigChangedError('The agent accounts');
    }
    for (const { profile } of accounts) {
      await removeAgentAccount(paths.file, profile);
    }
    await removeAgentAccountDirIfEmpty(paths.file);
    await unlink(paths.file).catch((cause: unknown) => {
      if (errorCode(cause) !== 'ENOENT') throw cause;
    });
  });
}

/**
 * Return every profile with its agent account. Used by `kash config
 * export`, `import` and the commands that check a profile before writing
 * it (vs `readConfig`, which resolves a single active profile). A profile
 * that has only an account file is included, so no secret is ever left out
 * of an export. When nothing exists yet, returns an empty file shape so
 * callers don't have to special-case "no config yet".
 */
export async function readWholeFile(opts: { configPath?: string } = {}): Promise<CliFile> {
  return await readWholeFileAt(resolveConfigPathsForOverride(opts.configPath));
}

async function readWholeFileAt(paths: ConfigPaths): Promise<CliFile> {
  const file = await readFileConfig(paths);
  const profiles: Record<string, CliConfig> = {};
  for (const name of await allProfileNames(paths, file)) {
    const account = await readAgentAccount(paths.file, name);
    profiles[name] = cliConfigSchema.parse({ ...(file.profiles[name] ?? {}), ...account });
  }
  return {
    version: 1,
    ...(file.currentProfile === undefined ? {} : { currentProfile: file.currentProfile }),
    profiles,
  };
}

/**
 * Replace every profile with the supplied shape, each agent account in its
 * own file. Used by `kash config import`. Validates against `cliFileSchema`
 * to prevent garbage from landing on disk. New and changed accounts are
 * written before the config file, and accounts of profiles no longer in
 * `file` are removed after it, so a crash part-way loses no secret.
 *
 * Caller-side concerns (merge vs. overwrite, redaction policy, confirming
 * the loss of a secret) are handled in the import command — this helper is
 * pure persistence.
 */
export async function writeWholeFile(
  file: CliFile,
  opts: {
    readonly configPath?: string;
    /**
     * Every profile, its agent account included, as the caller read it
     * ({@link readWholeFile}). Under the config file's lock the local config
     * must still be exactly that, or nothing is written (CONFLICT).
     */
    readonly expect: CliFile;
  }
): Promise<void> {
  const paths = resolveConfigPathsForOverride(opts.configPath);
  const validated = cliFileSchema.parse(file);
  await withFileLock(paths.dir, paths.file, async () => {
    if (!isDeepStrictEqual(await readWholeFileAt(paths), opts.expect)) {
      throw new ConfigChangedError('The local config');
    }
    const stored = await readFileConfig(paths);
    const before = await allProfileNames(paths, stored);
    const profiles: Record<string, StoredProfile> = {};
    for (const [name, profile] of Object.entries(validated.profiles)) {
      const account = pickAgentAccountState(profile);
      await withAgentAccountLock(paths.file, name, async (current) => {
        if (!sameJson(current.state, account)) {
          await writeAgentAccount(paths.file, name, current, account);
        }
      });
      profiles[name] = storedProfileSchema.parse(omitAgentAccountFields(profile));
    }
    await writeFileConfig(paths, {
      version: 1,
      ...(validated.currentProfile === undefined
        ? {}
        : { currentProfile: validated.currentProfile }),
      profiles,
    });
    for (const name of before.filter((candidate) => !(candidate in validated.profiles))) {
      await withAgentAccountLock(paths.file, name, async (current) => {
        await writeAgentAccount(paths.file, name, current, {});
      });
    }
  });
}
