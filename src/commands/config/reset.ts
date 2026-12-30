/**
 * `kash config reset` — delete the on-disk config file and the agent
 * account files beside it. Any other file in the accounts directory is
 * kept.
 *
 * Asks for confirmation when stdin is a TTY (the common interactive
 * case). In `--json` or `--quiet` mode, runs unconditionally so
 * scripts don't hang waiting for input — unless an agent account would be
 * deleted: its secret cannot be recovered, so that needs `--yes` in every
 * mode, and the terminal's question names it.
 *
 * The accounts are listed before the question and again under the config
 * file's lock; the reset deletes nothing unless the two agree, so an
 * account another `kash` process stored meanwhile is never deleted
 * unconfirmed.
 */

import { existsSync } from 'node:fs';
import readline from 'node:readline/promises';

import { Command } from 'commander';

import { toCliError } from '../../errors.js';
import {
  deleteConfig,
  listAgentAccounts,
  resolveConfigPathsForOverride,
} from '../../utils/config-store.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, printJson } from '../../utils/output.js';
import { secretsDirOf } from '../../utils/secret-files.js';
import { confirmSecretLoss } from '../../utils/secret-guard.js';

type ResetOptions = {
  yes?: boolean;
};

export const resetConfigCommand = new Command('reset')
  .description('Delete ~/.kash/config.json and the agent accounts beside it.')
  .option('-y, --yes', 'skip the confirmation (required to delete an agent account secret)')
  .addHelpText(
    'after',
    `
An agent account's secret (in ~/.kash/config.json.accounts/) is deleted
too, and it cannot be recovered: back it up first. Deleting one needs
--yes in every mode, or a yes at the terminal. Other files in that
directory are kept, and so are the keys and signing secrets saved in
~/.kash/config.json.keys/: delete those files yourself.

Examples:
  $ kash config reset
  $ kash config reset --json --quiet
`
  )
  .action(async (options: ResetOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const paths = resolveConfigPathsForOverride(globals.configPath);

    const configPathOpt =
      globals.configPath === undefined ? {} : { configPath: globals.configPath };
    let accounts;
    try {
      accounts = await listAgentAccounts(configPathOpt);
    } catch (cause) {
      throw toCliError(cause);
    }
    const yes = options.yes === true;
    let confirmed: boolean;
    if (accounts.length > 0) {
      confirmed = await confirmSecretLoss(accounts, {
        action: 'Resetting the config',
        yes,
        globals,
      });
    } else {
      const interactive = process.stdin.isTTY && !globals.quiet && !globals.json;
      confirmed = yes || !interactive ? true : await confirm(paths.file);
    }
    if (!confirmed) {
      log.info('Aborted. Nothing was deleted.');
      return;
    }

    try {
      await deleteConfig({ ...configPathOpt, expect: accounts });
    } catch (cause) {
      throw toCliError(cause);
    }

    const kept = secretsDirOf(paths.file);
    const keepsSecretFiles = existsSync(kept);
    if (globals.json) {
      printJson({
        ok: true,
        deleted: paths.file,
        deletedAccounts: accounts.map((account) => account.profile),
        ...(keepsSecretFiles ? { keptSecretFiles: kept } : {}),
      });
      return;
    }
    log.success(`Deleted ${paths.file}.`);
    if (accounts.length > 0) {
      log.warn(
        `Deleted the agent account of ${accounts.map((account) => `"${account.profile}"`).join(', ')}.`
      );
    }
    if (keepsSecretFiles) {
      log.warn(`The keys and signing secrets saved in ${kept} were not deleted.`);
    }
  });

async function confirm(path: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`Delete ${path}? [y/N] `);
    return answer.trim().toLowerCase().startsWith('y');
  } finally {
    rl.close();
  }
}
