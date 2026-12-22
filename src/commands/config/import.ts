/**
 * `kash config import` — merge a config bundle (produced by
 * `kash config export`) into the local config file.
 *
 * **Source.** Reads from `<file>` argument, or stdin when no argument
 * is given. The input must match the v1 file shape; anything else is
 * rejected as INVALID_INPUT.
 *
 * **Merge policy.** Profiles in the imported file are merged into the
 * existing profiles map. By default, existing profiles with the same
 * name are OVERWRITTEN. Pass `--no-overwrite` to skip those — useful
 * when restoring a backup against a partial config.
 *
 * **Redaction guard.** A bundle with any profile whose `apiKey` or
 * `accountSecret` is still the literal marker (`<redacted>` from
 * `config export` without `--include-secrets`) is refused with a clear
 * error, and nothing is written. We don't want to silently overwrite a
 * working key, or an agent account's only secret, with a placeholder.
 *
 * **Secret guard.** Overwriting a profile whose agent account secret the
 * bundle does not carry (another secret, or none) deletes that secret, and
 * it cannot be recovered. That needs `--yes` in every mode, or a yes at the
 * terminal; otherwise nothing is written. The merge and the secrets it
 * puts at risk are computed from the local config as read, and the write
 * runs only if, under the config file's lock, the local config is still
 * exactly that: a profile or secret another `kash` process stored
 * meanwhile is never dropped unconfirmed.
 *
 * **currentProfile.** If the imported file specifies a
 * `currentProfile`, we use it — but only if that profile actually
 * lands in the merged file. Otherwise we keep the existing
 * `currentProfile` unchanged.
 */

import { readFile } from 'node:fs/promises';

import { Command } from 'commander';

import { CliError, toCliError } from '../../errors.js';
import { agentAccountFile } from '../../utils/agent-account-store.js';
import {
  cliFileSchema,
  migrateFileShape,
  type CliConfig,
  type CliFile,
} from '../../utils/config-file.js';
import {
  readWholeFile,
  resolveConfigPathsForOverride,
  writeWholeFile,
} from '../../utils/config-store.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, print, printJson, style } from '../../utils/output.js';
import { confirmSecretLoss, type SecretAtRisk } from '../../utils/secret-guard.js';

import { REDACTED_SECRET_MARKER, redactSecrets, SECRET_PROFILE_FIELDS } from './export.js';

type ImportOptions = {
  // Commander stores `--no-overwrite` as `{ overwrite: false }` —
  // the default for a `--no-X` boolean option is `true`, so the
  // explicit `false` means the user passed `--no-overwrite`.
  overwrite?: boolean;
  dryRun?: boolean;
  yes?: boolean;
};

export const importConfigCommand = new Command('import')
  .description('Merge a `kash config export` bundle into the local config (mode 0600).')
  .argument('[file]', 'path to a JSON bundle (omit to read from stdin)')
  .option('--no-overwrite', 'skip profiles whose name already exists locally')
  .option('--dry-run', 'preview the merge without writing to disk')
  .option('-y, --yes', 'overwrite a profile even if that deletes its agent account secret')
  .addHelpText(
    'after',
    `
Examples:
  $ kash config import kash.json
  $ kash config export --include-secrets | ssh prod-host kash config import
  $ kash config import kash.json --no-overwrite       # never replace existing profiles
  $ kash config import kash.json --dry-run --json     # preview the merged result

Notes:
  - The input format is exactly what \`kash config export\` produces.
  - Profiles whose apiKey or accountSecret is still \`${REDACTED_SECRET_MARKER}\` are
    refused — re-export with --include-secrets to get a round-trippable bundle.
  - --dry-run emits the merged file shape without persisting it. Useful
    for diffing against the on-disk file before committing to a write.
  - Overwriting a profile whose agent account secret the bundle does not
    carry deletes that secret, which cannot be recovered: it needs --yes in
    every mode, or a yes at the terminal.
`
  )
  .action(async (file: string | undefined, options: ImportOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    try {
      const raw = await readSource(file);
      const parsed = parseAndValidate(raw);

      const existing = await readWholeFile({
        ...(globals.configPath === undefined ? {} : { configPath: globals.configPath }),
      });
      const merged = mergeFiles(existing, parsed, options.overwrite === false);
      const configFile = resolveConfigPathsForOverride(globals.configPath).file;
      const atRisk = secretsLost(existing, merged, configFile);
      // What is printed never carries a key or a secret: the merge holds
      // every existing profile's, not only the bundle's.
      const shown = redactSecrets(merged);

      if (options.dryRun === true) {
        if (globals.json) {
          printJson({ merged: shown, written: false });
        } else {
          log.info('Dry run — no changes written.');
          print(JSON.stringify(shown, null, 2));
        }
        return;
      }

      const confirmed = await confirmSecretLoss(atRisk, {
        action: 'Importing the bundle',
        yes: options.yes === true,
        globals,
      });
      if (!confirmed) {
        log.info('Aborted. Nothing was written.');
        return;
      }

      await writeWholeFile(merged, {
        ...(globals.configPath === undefined ? {} : { configPath: globals.configPath }),
        expect: existing,
      });

      if (globals.json) {
        printJson({
          merged: shown,
          written: true,
          profiles: Object.keys(merged.profiles).sort(),
          currentProfile: merged.currentProfile ?? null,
        });
        return;
      }

      const importedNames = Object.keys(parsed.profiles);
      const merged_n = Object.keys(merged.profiles).length;
      log.success(
        `Imported ${String(importedNames.length)} profile(s); local config now has ${String(merged_n)} profile(s).`
      );
      if (merged.currentProfile) {
        log.info(`Active profile: ${style.bold(merged.currentProfile)}`);
      }
    } catch (cause) {
      throw toCliError(cause);
    }
  });

async function readSource(file: string | undefined): Promise<string> {
  if (file !== undefined) {
    try {
      return await readFile(file, 'utf8');
    } catch (cause) {
      throw new CliError(`Failed to read ${file}.`, {
        code: 'CONFIGURATION',
        recoverable: true,
        suggestion: 'Verify the path exists and is readable.',
        cause,
      });
    }
  }
  // No file: read from stdin. process.stdin is async iterable in Node 22+.
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    // process.stdin emits Buffer in binary streams and string in
    // text mode; coerce both into Buffer so concat is well-typed.
    if (typeof chunk === 'string') {
      chunks.push(Buffer.from(chunk));
    } else if (chunk instanceof Buffer) {
      chunks.push(chunk);
    } else {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
  }
  if (chunks.length === 0) {
    throw new CliError('No input received on stdin.', {
      code: 'INVALID_INPUT',
      recoverable: true,
      suggestion: 'Pass a path argument or pipe a `kash config export` bundle into stdin.',
    });
  }
  // Strip a leading UTF-8 BOM. Notepad / VSCode-with-utf8bom and many
  // Windows tools prepend U+FEFF to UTF-8 files; without the strip,
  // `JSON.parse` chokes on the leading non-whitespace character.
  const { stripBom } = await import('../../utils/stdin.js');
  return stripBom(Buffer.concat(chunks).toString('utf8'));
}

function parseAndValidate(raw: string): CliFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new CliError('Input is not valid JSON.', {
      code: 'INVALID_INPUT',
      recoverable: true,
      suggestion:
        'The bundle must match the output of `kash config export`. Re-run that command and pipe the result.',
      cause,
    });
  }
  // The redaction check runs before the schema so users get the "you
  // exported without --include-secrets" message rather than a generic
  // validation error (`<redacted>` fails both fields' formats).
  refuseRedactedSecrets(parsed);
  // A bundle exported by an earlier version may carry retired fields; bring
  // it up to the current shape exactly as a read of the config file would.
  const result = cliFileSchema.safeParse(migrateFileShape(parsed));
  if (!result.success) {
    const first = result.error.issues[0];
    throw new CliError(
      `Input does not match the config file shape${
        first ? `: ${first.path.join('.')}: ${first.message}` : '.'
      }`,
      {
        code: 'INVALID_INPUT',
        recoverable: true,
        suggestion: 'Re-export from a known-good machine via `kash config export`.',
      }
    );
  }
  return result.data;
}

/**
 * Refuse a bundle in which any profile still carries the redaction marker
 * in a secret field. Reads the parsed JSON, so the bundle's whitespace
 * cannot hide a marker (the raw-text scan it replaces missed compact JSON). Each secret field names its own message.
 */
function refuseRedactedSecrets(parsed: unknown): void {
  if (!isRecord(parsed)) return;
  // The root too: a pre-v1 bundle is one flat profile.
  const profiles = [
    parsed,
    ...(isRecord(parsed['profiles']) ? Object.values(parsed['profiles']) : []),
  ];
  for (const field of SECRET_PROFILE_FIELDS) {
    const redacted = profiles.some(
      (profile) => isRecord(profile) && profile[field] === REDACTED_SECRET_MARKER
    );
    if (!redacted) continue;
    throw new CliError(
      field === 'apiKey'
        ? 'Bundle contains redacted API keys — cannot import.'
        : 'Bundle contains a redacted account secret — cannot import.',
      {
        code: 'INVALID_INPUT',
        recoverable: true,
        suggestion:
          'Re-run `kash config export --include-secrets` on the source machine to produce a round-trippable bundle.',
      }
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The profiles whose stored account secret `merged` no longer holds. */
function secretsLost(existing: CliFile, merged: CliFile, configFile: string): SecretAtRisk[] {
  return Object.entries(existing.profiles)
    .filter(
      ([name, profile]) =>
        profile.accountSecret !== undefined &&
        merged.profiles[name]?.accountSecret !== profile.accountSecret
    )
    .map(([profile]) => ({ profile, file: agentAccountFile(configFile, profile) }));
}

function mergeFiles(existing: CliFile, incoming: CliFile, noOverwrite: boolean): CliFile {
  const profiles: Record<string, CliConfig> = { ...existing.profiles };
  for (const [name, profile] of Object.entries(incoming.profiles)) {
    if (noOverwrite && name in profiles) continue;
    profiles[name] = profile;
  }

  // Decide currentProfile: incoming wins only if it points at a real
  // profile post-merge. Otherwise keep the existing setting.
  let currentProfile = existing.currentProfile;
  if (incoming.currentProfile && incoming.currentProfile in profiles) {
    currentProfile = incoming.currentProfile;
  }

  return {
    version: 1,
    ...(currentProfile === undefined ? {} : { currentProfile }),
    profiles,
  };
}
