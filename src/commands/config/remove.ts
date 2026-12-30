/**
 * `kash config remove <profile>` — delete a named profile from the
 * config file, with its agent account. Refuses to delete the active
 * profile, the one KASH_PROFILE selects included (consistent with `kash auth logout` which only clears the
 * apiKey). A profile holding an agent account secret is deleted only with
 * `--yes` or a yes at the terminal: the secret cannot be recovered. The
 * account file is checked again under the config file's lock, so one
 * another `kash` process stored after the check is never deleted
 * unconfirmed.
 *
 * Symmetric with `kash config use` and `kash config profiles`: every
 * write surface a multi-profile setup needs is now a first-class
 * command.
 */

import { Command } from 'commander';

import { toCliError } from '../../errors.js';
import { deleteProfile, listAgentAccounts, listProfiles } from '../../utils/config-store.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, printJson } from '../../utils/output.js';
import { isCredentialName } from '../../utils/scrub.js';
import { confirmSecretLoss } from '../../utils/secret-guard.js';

export const removeProfileCommand = new Command('remove')
  .description('Delete a named profile from the config file.')
  .argument('<profile>', 'profile name to remove')
  .option('-y, --yes', 'delete the profile even if it holds an agent account secret')
  .addHelpText(
    'after',
    `
A profile's agent account secret is deleted with it, and it cannot be
recovered: back up its account file first. Deleting one needs --yes in
every mode, or a yes at the terminal. The keys and signing secrets saved in
~/.kash/config.json.keys/ are kept: delete those files yourself.

Examples:
  $ kash config remove staging
  $ kash config remove old-profile --json --quiet
`
  )
  .action(async (profile: string, options: { yes?: boolean }, cmd: Command) => {
    const globals = readGlobals(cmd);
    const configPathOpt =
      globals.configPath === undefined ? {} : { configPath: globals.configPath };
    let shown: string;
    let updated;
    try {
      // A key or a secret typed as the name is not repeated.
      const { profiles } = await listProfiles(configPathOpt);
      shown = isCredentialName(profile, profiles.includes(profile)) ? '[hidden]' : profile;
      const atRisk = (await listAgentAccounts(configPathOpt)).filter(
        (account) => account.profile === profile
      );
      const confirmed = await confirmSecretLoss(atRisk, {
        action: `Removing profile "${shown}"`,
        yes: options.yes === true,
        globals,
      });
      if (!confirmed) {
        log.info('Aborted. Nothing was deleted.');
        return;
      }
      updated = await deleteProfile(profile, { ...configPathOpt, expect: atRisk[0] });
    } catch (cause) {
      throw toCliError(cause);
    }

    if (globals.json) {
      printJson({
        ok: true,
        removed: shown,
        profiles: updated,
      });
      return;
    }
    log.success(`Profile "${shown}" removed.`);
  });
