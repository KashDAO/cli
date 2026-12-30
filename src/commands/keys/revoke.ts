/**
 * `kash keys revoke <keyId> | --self`: revoke one of the account's keys.
 *
 * With `<keyId>` it acts with the account secret the profile holds (agent
 * accounts). With `--self` it revokes the key this run sends, with that key,
 * and then removes it from the profile; any user key may revoke itself.
 * Either way the key stops authenticating within 60 seconds.
 */

import { Command } from 'commander';

import { CliValidationError, toCliError } from '../../errors.js';
import {
  loadAgentAccount,
  profileWriteOptions,
  toAgentAccountCliError,
} from '../../utils/agent-account.js';
import { buildClient } from '../../utils/client.js';
import { clearConfigField } from '../../utils/config-store.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, printJson } from '../../utils/output.js';

import type { ResolvedConfig } from '../../utils/config-store.js';

type RevokeOptions = {
  self?: boolean;
};

export const revokeKeyCommand = new Command('revoke')
  .description('Revoke a key of the account with the account secret, or the profile key (--self).')
  .argument('[keyId]', 'the key to revoke, with the account secret (see kash keys list)')
  .option('--self', 'revoke the key this run sends and remove it from the profile')
  .addHelpText(
    'after',
    `
Pass exactly one of <keyId> or --self.

Examples:
  $ kash keys revoke 5d1c...      # agent accounts: with the account secret
  $ kash keys revoke --self       # any key: revoke the profile's own key
`
  )
  .action(async (keyId: string | undefined, options: RevokeOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const self = options.self === true;
    if ((keyId === undefined) === !self) {
      throw new CliValidationError(
        'Pass exactly one of <keyId> or --self.',
        'With <keyId> it revokes a key with the account secret; with --self, the key this run sends.',
        'keyId'
      );
    }

    if (keyId !== undefined) {
      const account = await loadAgentAccount(globals).catch((cause: unknown) => {
        throw toAgentAccountCliError(cause, {});
      });
      try {
        await account.client.accounts.revokeKey(account.signupId, keyId, {
          accountSecret: account.accountSecret,
        });
      } catch (cause) {
        throw toAgentAccountCliError(cause, { signupId: account.signupId });
      }
      if (globals.json) {
        printJson({ revoked: true, keyId, self: false, profileKeyCleared: false });
        return;
      }
      log.success(`API key ${keyId} revoked. It stops authenticating within 60 seconds.`);
      return;
    }

    let cleared = false;
    let source: ResolvedConfig['sources']['apiKey'] = 'unset';
    try {
      const { client, config } = await buildClient({ requireAuth: true, globals });
      await client.apiKeys.revokeSelf();
      // Only a key the profile holds is removed; the variable and the file are the caller's.
      source = config.sources.apiKey;
      if (source === 'file') {
        await clearConfigField('apiKey', profileWriteOptions(config, globals));
        cleared = true;
      }
    } catch (cause) {
      throw toCliError(cause);
    }
    if (globals.json) {
      printJson({ revoked: true, keyId: null, self: true, profileKeyCleared: cleared });
      return;
    }
    log.success('The API key this run sent is revoked. It stops authenticating within 60 seconds.');
    if (cleared) log.info('It is removed from the profile.');
    if (source === 'env') log.warn('It came from KASH_API_KEY: unset it.');
    if (source === 'key-file') log.warn('It came from the file --key-from names: delete the file.');
  });
