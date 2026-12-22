/**
 * `kash config export` — dump the entire multi-profile config to
 * stdout (or a file via `--out`).
 *
 * **Default redaction.** API keys and agent account secrets are replaced
 * with the literal string `<redacted>` so the dump is safe to commit to a
 * shared bucket or paste into a support ticket. Pass `--include-secrets` to
 * opt into round-trippable export (e.g. moving a profile to a new machine).
 * `--out` writes atomically at mode 0600 (`writeFileAtomic`).
 *
 * **Round-trip pairing.** Output of this command is the canonical
 * input for `kash config import`. The file format mirrors the
 * on-disk shape: `{ version: 1, currentProfile, profiles: {...} }`.
 */

import { Command } from 'commander';

import { CliError, toCliError } from '../../errors.js';
import { readWholeFile } from '../../utils/config-store.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, print, printJson } from '../../utils/output.js';
import { writeFileAtomic } from '../../utils/secure-write.js';

import type { CliConfig, CliFile } from '../../utils/config-file.js';

const REDACTED = '<redacted>';

type ExportOptions = {
  out?: string;
  includeSecrets?: boolean;
};

export const exportConfigCommand = new Command('export')
  .description('Dump the entire multi-profile config (secrets redacted by default).')
  .option('-o, --out <path>', 'write to a file instead of stdout (mode 0600)')
  .option(
    '--include-secrets',
    'include raw API keys and account secrets in the export (round-trippable)'
  )
  .addHelpText(
    'after',
    `
Examples:
  $ kash config export                                    # safe-by-default; redacted JSON to stdout
  $ kash config export --out kash-config.json             # write to a file (mode 0600)
  $ kash config export --include-secrets --out kash.json  # round-trippable (DO NOT commit)

Notes:
  - Without --include-secrets, every \`apiKey\` and \`accountSecret\` is replaced
    with \`${REDACTED}\` — safe to commit and share for debugging without
    leaking credentials.
  - An agent account's secret controls the account: whoever holds an export
    made with --include-secrets holds the account.
  - The output is the canonical input for \`kash config import\`. Imports
    refuse a profile whose apiKey or accountSecret is still \`${REDACTED}\`.
  - Use --out to route to a file the CLI can write at mode 0600. Stdout
    inherits whatever umask the parent shell has.
`
  )
  .action(async (options: ExportOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    try {
      const file = await readWholeFile({
        ...(globals.configPath === undefined ? {} : { configPath: globals.configPath }),
      });

      // Walk every profile and redact apiKey and accountSecret unless the
      // caller asked to include secrets. The other fields are configuration, not
      // secrets, and are kept as-is.
      const sanitized = options.includeSecrets === true ? file : redactSecrets(file);

      const payload = JSON.stringify(sanitized, null, 2);

      if (options.out) {
        try {
          await writeFileAtomic(options.out, `${payload}\n`);
          if (!globals.json) {
            log.success(`Wrote ${options.out} (mode 0600).`);
            if (!options.includeSecrets) {
              log.info(
                `Secrets redacted. Pass --include-secrets to produce a round-trippable export.`
              );
            }
          }
        } catch (cause) {
          throw new CliError(`Failed to write ${options.out}.`, {
            code: 'CONFIGURATION',
            recoverable: true,
            suggestion: 'Verify the path is writable and the parent directory exists.',
            cause,
          });
        }
        return;
      }

      // No --out: dump JSON to stdout. Honor --json by emitting the
      // file shape (same payload, but routed through printJson so
      // pretty/compact respects --quiet). Without --json we still emit
      // JSON because that's the only sensible export format — but skip
      // the human-mode banner.
      if (globals.json) {
        printJson(sanitized);
      } else {
        // Plain stdout. Append a header to stderr (so it doesn't
        // pollute the JSON pipe) noting the redaction policy.
        if (!options.includeSecrets) {
          log.info(`Secrets redacted. Pass --include-secrets for round-trippable export.`);
        }
        print(payload);
      }
    } catch (cause) {
      throw toCliError(cause);
    }
  });

/** The profile fields `config export` redacts unless `--include-secrets`. */
export const SECRET_PROFILE_FIELDS = ['apiKey', 'accountSecret'] as const;

/**
 * Every profile with its `apiKey` and `accountSecret` replaced by the
 * marker. The other fields are configuration, not secrets, and are kept.
 */
export function redactSecrets(file: CliFile): CliFile {
  return {
    ...file,
    profiles: Object.fromEntries(
      Object.entries(file.profiles).map(([name, profile]) => [name, redactProfile(profile)])
    ),
  };
}

function redactProfile(profile: CliConfig): CliConfig {
  // Use a marker the importer can detect: no real key (they start with
  // `kash_`) or secret (base64url only) can be `<redacted>`.
  const sanitized: Record<string, unknown> = { ...profile };
  for (const field of SECRET_PROFILE_FIELDS) {
    if (sanitized[field] !== undefined) sanitized[field] = REDACTED;
  }
  return sanitized as CliConfig;
}

export { REDACTED as REDACTED_SECRET_MARKER };
