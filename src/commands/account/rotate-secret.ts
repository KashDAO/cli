/**
 * `kash account rotate-secret`: replace the agent account's secret with a new
 * one this command generates, and store it in the profile.
 *
 * The new secret is written to the profile's account file before it is sent
 * and becomes the profile's secret once the API confirms the rotation, each
 * write a compare-and-swap (`secret-rotation.ts`). A run that
 * crashed or lost the answer is finished by running the command again. The
 * account's keys are untouched. No character of either secret is printed.
 */

import { Command } from 'commander';

import {
  configFileOf,
  loadAgentAccount,
  profileWriteOptions,
  toAgentAccountCliError,
} from '../../utils/agent-account.js';
import { formatDate } from '../../utils/formatting.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, print, printJson, style } from '../../utils/output.js';
import { rotateAccountSecret } from '../../utils/secret-rotation.js';

export const rotateAccountSecretCommand = new Command('rotate-secret')
  .description("Replace the agent account's secret with a new one and store it in the profile.")
  .addHelpText(
    'after',
    `
The new secret is generated here and stored in the profile's account file
(never printed). From then on the old secret no longer opens the account:
replace any backup of the account file. API keys keep working.

If the command is interrupted, run it again: it finishes the same rotation.

Examples:
  $ kash account rotate-secret
  $ kash account rotate-secret --json --quiet | jq -r .rotatedAt
`
  )
  .action(async (_options: unknown, cmd: Command) => {
    const globals = readGlobals(cmd);
    const account = await loadAgentAccount(globals, { rotation: true }).catch((cause: unknown) => {
      throw toAgentAccountCliError(cause, {});
    });
    let result;
    try {
      result = await rotateAccountSecret(account, profileWriteOptions(account.config, globals));
    } catch (cause) {
      throw toAgentAccountCliError(cause, { signupId: account.signupId });
    }

    if (globals.json) {
      printJson({
        signupId: account.signupId,
        profile: account.config.profile,
        configFile: configFileOf(globals),
        accountFile: account.config.accountFile,
        rotatedAt: result.rotatedAt,
        resumed: result.resumed,
      });
      return;
    }
    log.success(
      result.resumed
        ? 'Finished the rotation of the account secret; the new secret is stored in the profile.'
        : 'Account secret rotated; the new secret is stored in the profile.'
    );
    print(`  ${style.dim('Profile     ')} ${account.config.profile}`);
    print(`  ${style.dim('Account file')} ${account.config.accountFile}`);
    if (result.rotatedAt !== null) {
      print(`  ${style.dim('Rotated at  ')} ${formatDate(result.rotatedAt)}`);
    }
    log.info('Back up the account file again: the old secret no longer opens the account.');
  });
