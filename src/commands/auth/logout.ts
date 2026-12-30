/**
 * `kash auth logout` — remove the stored API key.
 *
 * Only clears the `apiKey` field; the rest of the config (baseUrl,
 * chain id) survives so logging back in doesn't lose unrelated
 * preferences. If `KASH_API_KEY` is set in the environment, we warn
 * the user that env vars take precedence so the "logout" is partial.
 * An agent account's secret stays in the profile: it is the account, not
 * a session, and the note says so.
 */

import { Command } from 'commander';

import { clearConfigField, readConfig, readProfileState } from '../../utils/config-store.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, printJson } from '../../utils/output.js';

export const logoutCommand = new Command('logout')
  .description('Remove the stored API key from ~/.kash/config.json.')
  .addHelpText(
    'after',
    `
Examples:
  $ kash auth logout
  $ kash auth logout --profile staging
`
  )
  .action(async (_opts, cmd: Command) => {
    const globals = readGlobals(cmd);
    const scope = {
      ...(globals.profile === undefined ? {} : { profile: globals.profile }),
      ...(globals.configPath === undefined ? {} : { configPath: globals.configPath }),
    };
    const before = await readConfig(scope);
    const { profile } = before;
    // One profile, named once: the key is cleared where it was read.
    const { stored } = await readProfileState({ profile, configPath: globals.configPath });
    await clearConfigField('apiKey', { ...scope, profile });

    const envWillOverride = Boolean(process.env['KASH_API_KEY']);

    if (globals.json) {
      printJson({
        ok: true,
        profile,
        cleared: stored.apiKey !== undefined,
        envOverride: envWillOverride,
      });
      return;
    }

    if (stored.apiKey === undefined) {
      log.info(`No API key was stored for profile "${profile}".`);
    } else {
      log.success(`API key cleared from profile "${profile}".`);
    }
    if (before.accountSecret !== undefined) {
      log.info('The agent account secret stays in this profile; only the API key was removed.');
    }
    if (envWillOverride) {
      log.warn('KASH_API_KEY is still set in your environment. Unset it to fully log out.');
    }
  });
