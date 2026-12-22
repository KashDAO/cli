/**
 * Where a profile's agent account lives on disk: its own file, beside the
 * config file and never inside it.
 *
 *   ~/.kash/config.json                          the profiles (API key, base URL, version)
 *   ~/.kash/config.json.accounts/<profile>.json  one agent account per profile (0600)
 *
 * The account holds the sign-up id, the account secret and the requests
 * that have not finished (`signupPending`, `keyRequestPending`,
 * `secretRotationPending`). It is kept
 * out of the config file so that a CLI from before agent accounts, which
 * parses each profile strictly and refuses the whole file on a field it does
 * not know, can still read the config, and never advises resetting a file
 * that holds the only copy of the secret.
 *
 * Every config file has its own accounts directory, named after the config
 * file: `<dir>/<config file name>.accounts/` (`~/.kash/config.json.accounts/`
 * for the default, `./ci.json.accounts/` for `--config ./ci.json`), so two
 * config files never share an account and no generic directory name is
 * claimed.
 *
 * The directory may hold other files: only `<profile>.json` with a valid
 * profile name, its `.lock` and the atomic write's temp files are this
 * module's. Nothing else there is read, parsed, written or deleted, and the
 * directory itself is removed only when it is empty.
 *
 * The file also holds its `generation`, a counter every write moves, so a
 * compare-and-swap can tell a change undone since its read from no change
 * ({@link AgentAccountRecord}).
 *
 * Every write is atomic (`secure-write.ts`) and runs under the account
 * file's own lock (`file-lock.ts`), taken after the config file's lock,
 * which every writer of an account file holds. The writers here are the
 * store's primitives: only `config-store.ts` calls them, and only from a
 * write that names the state it expects (a sweep test holds that,
 * `agent-account-cas.test.ts`). Nothing here reads the
 * environment: the secret comes from this file only, and no command
 * displays any character of it.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, parse, sep } from 'node:path';

import { ACCOUNT_KEY_SCOPES, ACCOUNT_SECRET_PATTERN } from '@kashdao/sdk/accounts';
import { z } from 'zod';

import { causeMessage, CliConfigurationError } from '../errors.js';

import { ensureOwnerOnlyDir, withFileLock } from './file-lock.js';
import { errorCode, isAbsent, physicalPathSync } from './physical-path.js';
import { isProfileName } from './profile-name.js';
import { isAtomicTempFileOf, OWNER_ONLY_MODE, writeFileAtomic } from './secure-write.js';

const termsVersionSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'termsVersion must be a YYYY-MM-DD date');

/**
 * A sign-up started but not yet answered: the `Idempotency-Key` and body it
 * was sent with, stored before the first request so a re-run repeats the
 * same sign-up and a lost answer never leaves an account nobody can reach.
 *
 * `retryTermsVersion` is the current Terms version a `422` named when this
 * sign-up was re-sent. The earlier request may have created the account, so
 * the secret is kept, and a re-run may send this version with the same
 * `Idempotency-Key` once the operator accepts it.
 */
const signupPendingSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(255),
    termsVersion: termsVersionSchema,
    name: z.string().min(1).max(80).optional(),
    retryTermsVersion: termsVersionSchema.optional(),
  })
  .strict();

export type SignupPending = z.infer<typeof signupPendingSchema>;

/** The longest `webhookUrl` the API takes. */
export const WEBHOOK_URL_MAX_LENGTH = 2_048;

/**
 * A key issue or recovery sent with the account secret and not yet stored:
 * its `Idempotency-Key`, its body and when it was first written, stored
 * before the request so a re-run after a crash repeats it. The API then
 * answers with a replay naming the key the lost answer carried, which the
 * command revokes, rather than issuing a second key that nobody holds. The
 * API keeps the request's record for 24 hours, so `createdAt` bounds how
 * long a resume can rely on that replay. Cleared once the key is stored, or
 * once an answer shows nothing was issued.
 */
const keyRequestPendingSchema = z
  .object({
    action: z.enum(['issue', 'recover']),
    idempotencyKey: z.string().min(1).max(255),
    name: z.string().min(1).max(80),
    scopes: z.array(z.string().min(1)).min(1).max(ACCOUNT_KEY_SCOPES.length).optional(),
    webhookUrl: z.string().min(1).max(WEBHOOK_URL_MAX_LENGTH).optional(),
    createdAt: z.iso.datetime({ offset: true }),
    /** The run that took this request over to revoke the key it issued. */
    claimedBy: z.uuid().optional(),
  })
  .strict();

export type KeyRequestPending = z.infer<typeof keyRequestPendingSchema>;

/** An account secret; the message never quotes the value it refuses. */
const accountSecretSchema = z
  .string()
  .regex(ACCOUNT_SECRET_PATTERN, 'accountSecret must be 43 base64url characters');

/**
 * A rotation of the account secret sent, or about to be, and not yet
 * stored: the new secret and the `Idempotency-Key` it is sent with, written
 * before the request. Until the API answers, either secret
 * may be the account's, so both are kept: a re-run repeats the same request,
 * which the API answers from its record for 24 hours, and past that the
 * command asks the API which secret opens the account. Cleared, with the new
 * secret stored as `accountSecret`, once the rotation is confirmed, or alone
 * once an answer shows nothing was rotated.
 */
const secretRotationPendingSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(255),
    newAccountSecret: accountSecretSchema,
    createdAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type SecretRotationPending = z.infer<typeof secretRotationPendingSchema>;

/**
 * The agent account fields of a profile. No message below quotes the value
 * it refuses, so a malformed secret never reaches an error message.
 */
export const agentAccountShape = {
  /** The agent account's sign-up id, once the API has answered the sign-up. */
  signupId: z.uuid('signupId must be a UUID').optional(),
  /** The agent account secret: whoever holds it controls the account. */
  accountSecret: accountSecretSchema.optional(),
  signupPending: signupPendingSchema.optional(),
  keyRequestPending: keyRequestPendingSchema.optional(),
  secretRotationPending: secretRotationPendingSchema.optional(),
};

/** The names of the agent account fields, which live in the account file. */
export const AGENT_ACCOUNT_FIELDS = [
  'signupId',
  'accountSecret',
  'signupPending',
  'keyRequestPending',
  'secretRotationPending',
] as const;

export type AgentAccountField = (typeof AGENT_ACCOUNT_FIELDS)[number];

/** The agent account state of one profile. */
export type AgentAccountState = {
  readonly signupId?: string | undefined;
  readonly accountSecret?: string | undefined;
  readonly signupPending?: SignupPending | undefined;
  readonly keyRequestPending?: KeyRequestPending | undefined;
  readonly secretRotationPending?: SecretRotationPending | undefined;
};

/**
 * The whole agent account of one profile as a command last read or wrote
 * it: every field named, `undefined` for one that is absent, and the
 * file's {@link AgentAccountRecord.generation}. A write of an account field
 * expects one (`updateAgentAccount` in `config-store.ts`), and every key is
 * required so no caller can leave a field, or the generation, unchecked.
 */
export type AgentAccountSnapshot = AgentAccountValues & {
  readonly generation: number;
};

/** Every agent account field of a profile, named, `undefined` for one that is absent. */
export type AgentAccountValues = {
  readonly [F in AgentAccountField]: AgentAccountState[F];
};

/** The snapshot of `fields`' agent account, read at `generation`. */
export function agentAccountSnapshot(
  fields: AgentAccountState,
  generation: number
): AgentAccountSnapshot {
  return {
    signupId: fields.signupId,
    accountSecret: fields.accountSecret,
    signupPending: fields.signupPending,
    keyRequestPending: fields.keyRequestPending,
    secretRotationPending: fields.secretRotationPending,
    generation,
  };
}

/**
 * An account file as read: its state, and its generation, a counter every
 * write of the file increments, written in the same atomic replace as the
 * state. A compare-and-swap expects the generation it read, so it sees a
 * change that was undone since (ABA), which comparing values cannot. A
 * missing file, or one written by hand without the field, is generation 0.
 * The generation is bookkeeping, not a secret: it is never shown, exported
 * or imported.
 */
export type AgentAccountRecord = {
  readonly state: AgentAccountState;
  readonly generation: number;
};

/** The record of a profile with no account file. */
const NO_ACCOUNT: AgentAccountRecord = { state: {}, generation: 0 };

/** The cross-field rules of an agent account, wherever its fields are validated. */
export function refineAgentAccount(account: AgentAccountState, ctx: z.RefinementCtx): void {
  if (
    (account.signupId !== undefined || account.signupPending !== undefined) &&
    account.accountSecret === undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['accountSecret'],
      message: 'an agent account profile (signupId or signupPending) needs its accountSecret',
    });
  }
  if (account.signupId !== undefined && account.signupPending !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['signupPending'],
      message: 'signupId and signupPending cannot both be set',
    });
  }
  if (account.keyRequestPending !== undefined && account.signupId === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['keyRequestPending'],
      message: 'a pending key request needs the signupId of its account',
    });
  }
  if (account.secretRotationPending !== undefined && account.signupId === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['secretRotationPending'],
      message: 'a pending secret rotation needs the signupId of its account',
    });
  }
}

/** The on-disk shape of an account file. */
const agentAccountFileSchema = z
  .object({
    version: z.literal(1),
    generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    ...agentAccountShape,
  })
  .strict()
  .superRefine(refineAgentAccount);

/**
 * The directory holding the agent accounts of the config file at
 * `configFile`: the config file's own name with `.accounts` appended, beside
 * the file the path resolves to (its links followed), so each config file
 * maps to one directory, no two share one, and two links to one config
 * file share its accounts.
 */
export function agentAccountDir(configFile: string): string {
  const real = realConfigPath(configFile);
  return join(dirname(real), `${basename(real)}.accounts`);
}

/** Dangling links followed before a chain is treated as a loop (the kernel's own limit). */
const MAX_LINK_HOPS = 40;

/** Path separators: a backslash is one only on Windows; elsewhere it is part of a name. */
const SEPARATORS = process.platform === 'win32' ? /[\\/]+/ : /\/+/;

/**
 * The config file's physical path, where the kernel reads and writes it.
 *
 * A path that resolves is `physicalPathSync`'s answer, the same resolution
 * the config writer and the lock use (`physical-path.ts`). A path that does
 * not resolve keeps its deepest resolving ancestor
 * and appends the rest, which holds no link because none of it exists, so
 * it names the same directory once it is created. Its first missing entry
 * may be a link to nothing: that link's target is resolved the same way,
 * from the link's own directory. Reading never fails for a user who holds
 * no agent account (`secure-write.ts` refuses only a write through such a
 * link).
 *
 * Refused, as configuration errors: a path whose last segment is not a
 * file name (`assertNamesAFile`), and `..` in the part that does
 * not exist yet, which the kernel resolves only once that part exists.
 * Hard links to one config file are separate files to this store; the
 * config writer's atomic rename splits them on its next write anyway.
 */
function realConfigPath(configFile: string, hops = 0): string {
  assertNamesAFile(configFile);
  try {
    return physicalPathSync(configFile);
  } catch (cause) {
    if (!isAbsent(cause)) throw unresolvable(configFile, cause);
  }
  const root = parse(configFile).root;
  const parts = configFile.slice(root.length).split(SEPARATORS);
  const prefix = (count: number): string => root + parts.slice(0, count).join(sep) || '.';
  let resolved = parts.length - 1;
  let base = resolvedPath(configFile, prefix(resolved));
  while (base === undefined) {
    if (resolved === 0) throw unresolvable(configFile, `${prefix(0)} does not resolve`);
    resolved -= 1;
    base = resolvedPath(configFile, prefix(resolved));
  }
  const [missing = '', ...rest] = parts.slice(resolved);
  if (isLink(configFile, join(base, missing))) {
    if (hops === MAX_LINK_HOPS) throw tooManyLinks(configFile);
    const target = readLink(configFile, join(base, missing));
    const from = parse(target).root === '' ? base + sep + target : target;
    return realConfigPath([from, ...rest].join(sep), hops + 1);
  }
  const tail = [missing, ...rest].filter((part) => part !== '' && part !== '.');
  if (tail.includes('..')) throw parentOfMissing(configFile);
  return join(base, ...tail);
}

/** The physical path of `path`; `undefined` when the kernel finds nothing there. */
function resolvedPath(configFile: string, path: string): string | undefined {
  try {
    return physicalPathSync(path);
  } catch (cause) {
    if (isAbsent(cause)) return undefined;
    throw unresolvable(configFile, cause);
  }
}

function isLink(configFile: string, path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (cause) {
    if (isAbsent(cause)) return false;
    throw unresolvable(configFile, cause);
  }
}

function readLink(configFile: string, path: string): string {
  try {
    return readlinkSync(path);
  } catch (cause) {
    throw unresolvable(configFile, cause);
  }
}

/**
 * Refuse a config path whose last segment is not a file name: empty (a
 * trailing separator), `.` or `..`. `realpath` resolves `config.json/` and
 * `config.json/.` to the file while `readFile` refuses them, so the config
 * would read as empty while the agent account, secret included, was read
 * and written as the real file's.
 */
export function assertNamesAFile(configFile: string): void {
  const last = configFile.split(SEPARATORS).at(-1) ?? '';
  if (last === '' || last === '.' || last === '..') {
    throw new CliConfigurationError(
      `The config path ${configFile} does not end in a file name.`,
      'Name the config file itself, with no trailing separator, "." or "..".'
    );
  }
}

function parentOfMissing(configFile: string): CliConfigurationError {
  return new CliConfigurationError(
    `The config path ${configFile} steps out of a path that is not a directory yet with "..".`,
    'Name the config file by a path without ".." after a missing directory or a file.'
  );
}

function tooManyLinks(configFile: string): CliConfigurationError {
  return new CliConfigurationError(
    `Failed to resolve ${configFile} to find its agent accounts: too many symbolic links.`,
    'Verify the config path and its links do not form a loop.'
  );
}

function unresolvable(configFile: string, cause: unknown): CliConfigurationError {
  return new CliConfigurationError(
    `Failed to resolve ${configFile} to find its agent accounts: ${causeMessage(cause)}`,
    'Verify the config directory and its links are readable.'
  );
}

/**
 * The account file of `profile` for the config file at `configFile`. Only a
 * valid profile name names a file, so no path outside the directory, and no
 * file there that is not a profile's, is ever reached.
 */
export function agentAccountFile(configFile: string, profile: string): string {
  if (!isProfileName(profile)) {
    throw new CliConfigurationError(
      `"${profile}" is not a valid profile name.`,
      'Profile names accept letters, digits, underscore, dot, and dash; must be 1-64 characters.'
    );
  }
  return join(agentAccountDir(configFile), `${profile}${ACCOUNT_FILE_SUFFIX}`);
}

const ACCOUNT_FILE_SUFFIX = '.json';

/** The profile whose account file `entry` is, or `undefined` for any other file. */
function profileOfEntry(entry: string): string | undefined {
  if (!entry.endsWith(ACCOUNT_FILE_SUFFIX)) return undefined;
  const profile = entry.slice(0, -ACCOUNT_FILE_SUFFIX.length);
  return isProfileName(profile) ? profile : undefined;
}

/** Whether `state` holds anything worth a file. */
export function hasAgentAccountState(state: AgentAccountState): boolean {
  return AGENT_ACCOUNT_FIELDS.some((field) => state[field] !== undefined);
}

/** The agent account fields of `fields`, and nothing else. */
export function pickAgentAccountState(
  fields: Readonly<Record<string, unknown>>
): AgentAccountState {
  const picked: Record<string, unknown> = {};
  for (const field of AGENT_ACCOUNT_FIELDS) {
    if (fields[field] !== undefined) picked[field] = fields[field];
  }
  return picked as AgentAccountState;
}

/**
 * The advice for a config or account file that cannot be read. It never
 * suggests deleting anything: the account file holds the only copy of an
 * account secret.
 */
export function unreadableFileSuggestion(file: string): string {
  return `Back up ${file} and its directory first: an agent account's secret cannot be recovered. Then fix the file by hand, or move it aside.`;
}

/** Read the account of `profile`; an empty state when it has no file. */
export async function readAgentAccount(
  configFile: string,
  profile: string
): Promise<AgentAccountState> {
  return (await readAgentAccountRecord(configFile, profile)).state;
}

/** Read the account of `profile` with its generation; generation 0 when it has no file. */
export async function readAgentAccountRecord(
  configFile: string,
  profile: string
): Promise<AgentAccountRecord> {
  const file = agentAccountFile(configFile, profile);
  if (!existsSync(file)) return NO_ACCOUNT;
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (cause) {
    throw new CliConfigurationError(
      `Failed to read the agent account file at ${file}: ${causeMessage(cause)}`,
      unreadableFileSuggestion(file)
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The parser's message can quote the file's text, the secret included.
    throw new CliConfigurationError(
      `The agent account file at ${file} is not valid JSON.`,
      unreadableFileSuggestion(file)
    );
  }
  const result = agentAccountFileSchema.safeParse(parsed);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first?.path.join('.') ?? '(root)';
    throw new CliConfigurationError(
      `The agent account file at ${file} is invalid (${path}): ${first?.message ?? 'validation failed'}`,
      unreadableFileSuggestion(file)
    );
  }
  return { state: pickAgentAccountState(result.data), generation: result.data.generation ?? 0 };
}

/**
 * Run `work` holding the account file's lock, with its current record.
 * Callers that also write the config file already hold its lock.
 */
export async function withAgentAccountLock<T>(
  configFile: string,
  profile: string,
  work: (current: AgentAccountRecord) => Promise<T>
): Promise<T> {
  const file = agentAccountFile(configFile, profile);
  return await withFileLock(agentAccountDir(configFile), file, async () =>
    work(await readAgentAccountRecord(configFile, profile))
  );
}

/**
 * Persist `state` as the account of `profile`, replacing `current` (the
 * record read under the lock), at the next generation; or remove the file
 * when the state is empty. The caller holds the account file's lock. A
 * removed file reads as generation 0 again, so an expectation read before
 * the removal still matches a later account only if every value is the
 * same too, its random secret included. Returns the generation written.
 */
export async function writeAgentAccount(
  configFile: string,
  profile: string,
  current: AgentAccountRecord,
  state: AgentAccountState
): Promise<number> {
  const file = agentAccountFile(configFile, profile);
  if (!hasAgentAccountState(state)) {
    await unlink(file).catch((cause: unknown) => {
      if (!isAbsent(cause)) throw cause;
    });
    return NO_ACCOUNT.generation;
  }
  const validated = agentAccountFileSchema.parse({
    version: 1,
    generation: current.generation + 1,
    ...state,
  });
  await ensureOwnerOnlyDir(agentAccountDir(configFile));
  await writeFileAtomic(file, JSON.stringify(validated, null, 2), OWNER_ONLY_MODE);
  return validated.generation ?? NO_ACCOUNT.generation;
}

/** Every profile that has an account file, sorted. Any other file in the directory is ignored. */
export async function listAgentAccountProfiles(configFile: string): Promise<string[]> {
  const profiles: string[] = [];
  for (const entry of await readAccountDir(configFile)) {
    const profile = profileOfEntry(entry);
    if (profile !== undefined) profiles.push(profile);
  }
  return profiles.sort();
}

/** The names in the accounts directory; none when it does not exist. */
async function readAccountDir(configFile: string): Promise<string[]> {
  const dir = agentAccountDir(configFile);
  try {
    return await readdir(dir);
  } catch (cause) {
    if (isAbsent(cause)) return [];
    throw new CliConfigurationError(
      `Failed to list the agent accounts in ${dir}: ${causeMessage(cause)}`,
      'Verify the directory is readable.'
    );
  }
}

/**
 * A digest of an account file's bytes, to tell whether it changed between
 * a confirmation and the write it confirmed. Read without parsing, so a
 * file that cannot be parsed still has one; `null` when it cannot be read,
 * `undefined` when it no longer exists. Never the secret itself.
 */
export async function agentAccountFingerprint(
  configFile: string,
  profile: string
): Promise<string | null | undefined> {
  try {
    const raw = await readFile(agentAccountFile(configFile, profile));
    return createHash('sha256').update(raw).digest('hex');
  } catch (cause) {
    return isAbsent(cause) ? undefined : null;
  }
}

/**
 * Delete the account file of `profile` and any temp file a crashed write
 * left beside it, under the account file's lock, without parsing it: a
 * file that cannot be read is deleted too. The caller holds the config
 * file's lock and has confirmed the loss of the secret.
 */
export async function removeAgentAccount(configFile: string, profile: string): Promise<void> {
  const file = agentAccountFile(configFile, profile);
  const dir = agentAccountDir(configFile);
  if (!existsSync(dir)) return;
  await withFileLock(dir, file, async () => {
    const own = basename(file);
    const leftovers = (await readAccountDir(configFile)).filter((entry) =>
      isAtomicTempFileOf(entry, own)
    );
    for (const name of [own, ...leftovers]) {
      await unlink(join(dir, name)).catch((cause: unknown) => {
        if (!isAbsent(cause)) throw cause;
      });
    }
  });
}

/**
 * Remove the accounts directory when nothing is left in it. Never
 * recursive: a file this CLI did not write is the user's, and keeps the
 * directory.
 */
export async function removeAgentAccountDirIfEmpty(configFile: string): Promise<void> {
  await rmdir(agentAccountDir(configFile)).catch((cause: unknown) => {
    const code = errorCode(cause);
    if (!isAbsent(cause) && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw cause;
  });
}
