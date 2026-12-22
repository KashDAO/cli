/**
 * `kash balance`: the acting account's USDC on Solana (`GET /v1/balance`):
 * what the chain holds, what pending withdrawals hold back, and what is
 * left to trade or withdraw.
 *
 * Needs a key with `portfolio:read`. A user key reads its own account; a
 * partner key reads the account it names with `--account`. A balance the API
 * cannot read fails (`SERVER_ERROR`, `apiCode` `DEPENDENCY_UNAVAILABLE`); it
 * is never reported as zero.
 */

import { Command } from 'commander';

import { toCliError } from '../errors.js';
import { buildClient } from '../utils/client.js';
import { formatDate, formatUsdcAtomicExact } from '../utils/formatting.js';
import { accountOption, actsForAccount, readGlobals } from '../utils/global-options.js';
import { print, printJson, style } from '../utils/output.js';

export const balanceCommand = actsForAccount(new Command('balance'))
  .description("Show the account's USDC: on chain, held by pending withdrawals, and available.")
  .addHelpText(
    'after',
    `
Available is what a trade or a new withdrawal may spend: the USDC on chain
less what pending withdrawals hold.

Examples:
  $ kash balance
  $ kash balance --json --quiet | jq -r .availableAtomic
  $ kash --account <accountId> balance        # partner key: an account it created
`
  )
  .action(async (_opts, cmd: Command) => {
    const globals = readGlobals(cmd);
    let balance;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      balance = await client.balance.get(accountOption(globals));
    } catch (cause) {
      throw toCliError(cause);
    }

    if (globals.json) {
      printJson(balance);
      return;
    }
    print('');
    print(
      `  ${style.dim('Available          ')} ${formatUsdcAtomicExact(balance.availableAtomic)}`
    );
    print(`  ${style.dim('On chain           ')} ${formatUsdcAtomicExact(balance.usdcAtomic)}`);
    print(
      `  ${style.dim('Pending withdrawals')} ${formatUsdcAtomicExact(balance.pendingWithdrawalsAtomic)}`
    );
    print(`  ${style.dim('Read at            ')} ${formatDate(balance.observedAt)}`);
    if (balance.depositsCheckedAt !== undefined) {
      print(
        `  ${style.dim('Deposits checked   ')} ${
          balance.depositsCheckedAt === null
            ? style.dim('(not yet)')
            : formatDate(balance.depositsCheckedAt)
        }`
      );
    }
    print('');
  });
