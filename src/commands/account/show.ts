/**
 * `kash account show`: the calling key's own account: who operates it,
 * when it was created, and where its USDC goes (`GET /v1/account`).
 */

import { Command } from 'commander';

import { toCliError } from '../../errors.js';
import { buildClient } from '../../utils/client.js';
import { formatDate } from '../../utils/formatting.js';
import { readGlobals } from '../../utils/global-options.js';
import { print, printJson, style } from '../../utils/output.js';

import type { AccountResource } from '@kashdao/sdk/accounts';

export const showAccountCommand = new Command('show')
  .description('Show the account: who operates it and its deposit address.')
  .addHelpText(
    'after',
    `
Examples:
  $ kash account show
  $ kash account show --json --quiet | jq -r .depositAddress
`
  )
  .action(async (_opts, cmd: Command) => {
    const globals = readGlobals(cmd);
    let account: AccountResource;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      account = await client.account.get();
    } catch (cause) {
      throw toCliError(cause);
    }

    if (globals.json) {
      printJson(account);
      return;
    }
    const pending = style.dim('(not provisioned yet)');
    print('');
    print(`  ${style.dim('Account         ')} ${account.id}`);
    print(`  ${style.dim('Operated by     ')} ${account.operatedBy}`);
    print(`  ${style.dim('Created         ')} ${formatDate(account.createdAt)}`);
    print(`  ${style.dim('Deposit address ')} ${account.depositAddress ?? pending}`);
    print(`  ${style.dim('USDC account    ')} ${account.usdcTokenAccount ?? pending}`);
    print(`  ${style.dim('Country         ')} ${account.registrationCountry ?? style.dim('-')}`);
    print('');
  });
