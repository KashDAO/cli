/**
 * The config file's format on disk: the stored profile and file schemas,
 * the migrations a read applies to older shapes, and the raw read and
 * write of the file. `config-store.ts` builds every profile operation on
 * these; nothing else reads or writes the file itself.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { z } from 'zod';

import { CliConfigurationError } from '../errors.js';

import {
  AGENT_ACCOUNT_FIELDS,
  agentAccountFile,
  agentAccountShape,
  refineAgentAccount,
  unreadableFileSuggestion,
} from './agent-account-store.js';
import { isProfileName, profileNameSchema } from './profile-name.js';
import { OWNER_ONLY_MODE, writeFileAtomic } from './secure-write.js';

import type { ConfigPaths } from './config-store.js';

export const DEFAULT_PROFILE = 'default';

/**
 * Return a shallow copy of `obj` without the named property. Cleaner
 * than the `const { [k]: _removed, ...rest } = obj` rest-spread idiom
 * because it avoids the unused-variable lint dance.
 */
export function omitKey<T extends Record<string, unknown>, K extends keyof T>(
  obj: T,
  key: K
): Omit<T, K> {
  const result: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) {
    if (k !== key) result[k] = obj[k];
  }
  return result as Omit<T, K>;
}

/**
 * Profile fields earlier versions stored and 0.3.0 removed: the chain
 * setting (`defaultChainId` through 0.1.x, `defaultChain` in 0.2.x) and the
 * fields of the `kash protocol` / `kash eoa` commands. A config file that
 * still carries them is migrated by dropping them on read.
 */
const RETIRED_PROFILE_FIELDS = [
  'defaultChainId',
  'defaultChain',
  'rpcUrl',
  'smartAccount',
  'bundlerUrl',
  'bundlerProvider',
  'signerKeyRef',
  'customChain',
] as const;

export const apiVersionSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'apiVersion must be a YYYY-MM-DD date');

/**
 * The fields a profile keeps in the config file. Strict, and the same set a
 * CLI from before agent accounts reads, so the file stays readable by it.
 */
const profileFields = {
  apiKey: z
    .string()
    .startsWith('kash_', 'API keys start with "kash_"')
    .min(16, 'API key looks too short')
    .optional(),
  baseUrl: z.string().url('baseUrl must be a valid URL').optional(),
  /** Public-API version this profile pins (`YYYY-MM-DD`), sent as `X-Kash-Api-Version`. */
  apiVersion: apiVersionSchema.optional(),
};

export const storedProfileSchema = z.object(profileFields).strict();

/** A profile as the config file stores it: no agent account fields. */
export type StoredProfile = z.infer<typeof storedProfileSchema>;

/**
 * Schema for a single profile as the commands see it: the config file's
 * fields and the profile's agent account. Every field is optional so the
 * profile can hold partial state — e.g. only override `baseUrl` while
 * inheriting the API key from env.
 *
 * No message below quotes the value it refuses, so a malformed secret
 * never reaches an error message.
 */
export const cliConfigSchema = z
  .object({ ...profileFields, ...agentAccountShape })
  .strict()
  .superRefine(refineAgentAccount);

export type CliConfig = z.infer<typeof cliConfigSchema>;

/**
 * The config file. `currentProfile` is intentionally optional (no
 * `.default()`) so the source-attribution logic in `pickProfileName` can
 * distinguish "user explicitly persisted `default` via `kash config use
 * default`" (source: 'file') from "we fell through to the built-in default
 * because the file didn't carry a `currentProfile` field" (source:
 * 'default'). Both result in `'default'` as the active profile, but the
 * source attribution they report is different.
 */
const storedFileSchema = z
  .object({
    version: z.literal(1),
    currentProfile: profileNameSchema.optional(),
    profiles: z.record(profileNameSchema, storedProfileSchema).default({}),
  })
  .strict();

export type StoredFile = z.infer<typeof storedFileSchema>;

/**
 * Every profile with its agent account: what `kash config export` writes and
 * `kash config import` reads, and what {@link readWholeFile} returns.
 */
export const cliFileSchema = z
  .object({
    version: z.literal(1),
    currentProfile: profileNameSchema.optional(),
    profiles: z.record(profileNameSchema, cliConfigSchema).default({}),
  })
  .strict();

export type CliFile = z.infer<typeof cliFileSchema>;

export async function readFileConfig(paths: ConfigPaths): Promise<StoredFile> {
  if (!existsSync(paths.file)) return emptyFile();
  let raw: string;
  try {
    raw = await readFile(paths.file, 'utf8');
  } catch (cause) {
    throw new CliConfigurationError(
      `Failed to read config file at ${paths.file}: ${(cause as Error).message}`,
      unreadableFileSuggestion(paths.file)
    );
  }
  return parseFileContents(raw, paths.file);
}

function parseFileContents(raw: string, file: string): StoredFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The parser's message can quote the file's text, an API key included.
    throw new CliConfigurationError(
      `Config file at ${file} is not valid JSON.`,
      unreadableFileSuggestion(file)
    );
  }
  // Guard against valid-JSON-but-wrong-top-level (e.g. someone wrote
  // a string, a number, an array, or `null` to the file). Without this,
  // the v1 schema's "Expected object, received string" Zod error
  // bubbles up with no actionable hint.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliConfigurationError(
      `Config file at ${file} must contain a JSON object at the top level (got ${describeJsonRoot(parsed)}).`,
      unreadableFileSuggestion(file)
    );
  }
  const migrated = migrateFileShape(parsed);
  refuseInlineAgentAccount(migrated, file);
  const result = storedFileSchema.safeParse(migrated);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first?.path.join('.') ?? '(root)';
    throw new CliConfigurationError(
      `Config file at ${file} is invalid (${path}): ${first?.message ?? 'validation failed'}`,
      unreadableFileSuggestion(file)
    );
  }
  return result.data;
}

/**
 * Refuse a profile that holds agent account fields in the config file, as
 * a build of 0.5.0 from before the account file wrote them, and say where
 * they go. Names the fields and the file, never a value: the fields hold
 * the account secret. Never migrated by a read, which does not write.
 */
function refuseInlineAgentAccount(migrated: unknown, file: string): void {
  if (!isPlainObject(migrated) || !isPlainObject(migrated['profiles'])) return;
  for (const [name, profile] of Object.entries(migrated['profiles'])) {
    if (!isPlainObject(profile) || !isProfileName(name)) continue;
    const inline = AGENT_ACCOUNT_FIELDS.filter((field) => field in profile);
    if (inline.length === 0) continue;
    const accountFile = agentAccountFile(file, name);
    throw new CliConfigurationError(
      `Config file at ${file} holds agent account fields in profile "${name}" (${inline.join(', ')}); this CLI keeps them in ${accountFile}.`,
      `Back up ${file} first: an agent account's secret cannot be recovered. Then move those fields of "${name}", unchanged, out of the config file into ${accountFile} as one JSON object with "version": 1 (mode 0600), and never paste their values anywhere else.`
    );
  }
}

/** Describe a non-object JSON root for the user-facing error message. */
function describeJsonRoot(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Bring a config written by an earlier CLI version up to the current
 * shape. Two migrations, both pure:
 *
 *   - The legacy flat shape ({ apiKey?, baseUrl?, defaultChainId? } at the
 *     root) is wrapped as the `default` profile of a v1 file.
 *   - Retired fields (`RETIRED_PROFILE_FIELDS`) are dropped.
 *
 * Anything that does not look like an old shape passes through untouched so
 * the v1 schema raises its structured error. Used by every reader of the file
 * and by `kash config import`, so an exported 0.1.x config imports cleanly.
 */
export function migrateFileShape(parsed: unknown): unknown {
  if (!isPlainObject(parsed)) return parsed;
  if ('version' in parsed || 'profiles' in parsed) {
    if (!isPlainObject(parsed['profiles'])) return parsed;
    const profiles: Record<string, unknown> = {};
    for (const [name, profile] of Object.entries(parsed['profiles'])) {
      profiles[name] = migrateProfileFields(profile);
    }
    return { ...parsed, profiles };
  }
  // Legacy flat shape — wrap it as the default profile.
  const flat = storedProfileSchema.safeParse(migrateProfileFields(parsed));
  if (!flat.success) {
    return parsed; // let the v1 schema raise the structured error
  }
  return {
    version: 1,
    currentProfile: DEFAULT_PROFILE,
    profiles: { [DEFAULT_PROFILE]: flat.data },
  };
}

/** Bring one profile up to the current field set by dropping retired fields. */
function migrateProfileFields(profile: unknown): unknown {
  if (!isPlainObject(profile)) return profile;
  let current: Record<string, unknown> = profile;
  for (const field of RETIRED_PROFILE_FIELDS) {
    if (field in current) current = omitKey(current, field);
  }
  return current;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptyFile(): StoredFile {
  return storedFileSchema.parse({ version: 1 });
}

/** Persist the config file. Callers hold its lock, which created the directory. */
export async function writeFileConfig(paths: ConfigPaths, file: StoredFile): Promise<void> {
  await writeFileAtomic(paths.file, JSON.stringify(file, null, 2), OWNER_ONLY_MODE);
}
