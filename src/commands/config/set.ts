/**
 * `kash config set <key> <value>` — write a single config field.
 *
 * The value is parsed and validated by the same Zod schema used to
 * read the file, so corruption is impossible without bypassing the
 * CLI. Keys: `apiKey`, `baseUrl`, `apiVersion`.
 */

import { PRODUCTION_BASE_URL } from '@kashdao/sdk';
import { Command } from 'commander';

import { CliValidationError, toCliError } from '../../errors.js';
import { cliConfigSchema } from '../../utils/config-file.js';
import {
  updateConfig,
  type ProfilePatch,
  type ProfileField,
  type UpdateConfigResult,
} from '../../utils/config-store.js';
import { redact } from '../../utils/formatting.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, printJson } from '../../utils/output.js';

const TOP_LEVEL_KEYS = [
  'apiKey',
  'baseUrl',
  'apiVersion',
] as const satisfies readonly ProfileField[];
type TopLevelKey = (typeof TOP_LEVEL_KEYS)[number];

export const setConfigCommand = new Command('set')
  .description('Set a single config field.')
  .argument('<key>', `config key: ${TOP_LEVEL_KEYS.join(', ')}`)
  .argument('<value>', 'value to set')
  .addHelpText(
    'after',
    `
Examples:
  $ kash config set baseUrl https://api-staging.kash.bot/v1 --profile staging
  $ kash config set apiVersion 2026-08-19
`
  )
  .action(async (key: string, value: string, _opts, cmd: Command) => {
    const globals = readGlobals(cmd);
    let patch: ProfilePatch;
    try {
      patch = buildPatchForKey(key, value);
    } catch (cause) {
      throw toCliError(cause);
    }

    let result: UpdateConfigResult;
    try {
      result = await updateConfig(patch, {
        ...(globals.profile === undefined ? {} : { profile: globals.profile }),
        ...(globals.configPath === undefined ? {} : { configPath: globals.configPath }),
      });
    } catch (cause) {
      throw toCliError(cause);
    }

    if (globals.json) {
      // Report the profile updateConfig wrote, never the unresolved flag.
      // An API key is shown as every other command shows it, never whole.
      const value = result.stored[key as TopLevelKey] ?? null;
      printJson({
        ok: true,
        key,
        value: key === 'apiKey' && value !== null ? redact(value) : value,
        profile: result.profile,
      });
      return;
    }
    log.success(`Set ${key} on profile "${result.profile}".`);
  });

function isTopLevelKey(value: string): value is TopLevelKey {
  return (TOP_LEVEL_KEYS as readonly string[]).includes(value);
}

const VALUE_ADVICE: Readonly<Record<TopLevelKey, string>> = {
  apiKey: 'Pass a whole key, as Kash issued it. It starts with kash_live_ or kash_test_.',
  baseUrl: `Pass a URL with its scheme, for example ${PRODUCTION_BASE_URL}.`,
  apiVersion: 'Pass a dated API version, as YYYY-MM-DD.',
};

/** Resolve a key to a partial-config patch, validated against the schema. */
function buildPatchForKey(key: string, value: string): ProfilePatch {
  if (!isTopLevelKey(key)) {
    throw new CliValidationError(
      // Not repeated: with the two arguments swapped, it is the API key.
      'The first argument is not a config key.',
      `Allowed keys: ${TOP_LEVEL_KEYS.join(', ')}. The value goes after the key.`
    );
  }
  const candidate: ProfilePatch = { [key]: value };
  const checked = cliConfigSchema.safeParse(candidate);
  if (!checked.success) {
    // The schema's own words, never the value: it can be a key cut short.
    const reasons = [...new Set(checked.error.issues.map((issue) => issue.message))].join('; ');
    throw new CliValidationError(
      `The value for ${key} is not valid: ${reasons}. Nothing was changed.`,
      VALUE_ADVICE[key],
      key
    );
  }
  return candidate;
}
