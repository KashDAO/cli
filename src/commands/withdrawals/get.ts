/**
 * `kash withdrawals get <withdrawalId>`: one withdrawal of the account
 * (`GET /v1/withdrawals/{withdrawalId}`).
 */

import { Command } from 'commander';

import { toCliError } from '../../errors.js';
import { buildClient } from '../../utils/client.js';
import { colorStatus, formatDate, formatUsdcAtomicExact } from '../../utils/formatting.js';
import { readGlobals } from '../../utils/global-options.js';
import { print, printJson, style } from '../../utils/output.js';

export const getWithdrawalCommand = new Command('get')
  .description('Show one withdrawal of the account.')
  .argument('<withdrawalId>', 'the withdrawal id (kash withdrawals list)')
  .addHelpText(
    'after',
    `
Examples:
  $ kash withdrawals get 11111111-2222-4333-8444-555555555555
  $ kash withdrawals get <id> --json --quiet | jq -r .status
`
  )
  .action(async (withdrawalId: string, _options: unknown, cmd: Command) => {
    const globals = readGlobals(cmd);
    let w;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      w = await client.withdrawals.get(withdrawalId);
    } catch (cause) {
      throw toCliError(cause);
    }

    if (globals.json) {
      printJson(w);
      return;
    }
    const usdc = (atomic: string | null): string =>
      atomic === null ? '-' : formatUsdcAtomicExact(atomic);
    print('');
    print(`  ${style.dim('Withdrawal  ')} ${w.withdrawalId}`);
    print(`  ${style.dim('Status      ')} ${colorStatus(w.status)}`);
    print(`  ${style.dim('Amount      ')} ${usdc(w.amountAtomic)}`);
    print(`  ${style.dim('Delivered   ')} ${usdc(w.deliveredAmountAtomic)}`);
    print(`  ${style.dim('To          ')} ${w.destination.address} (${w.destination.network})`);
    print(`  ${style.dim('Route       ')} ${w.route}`);
    print(
      `  ${style.dim('Asked by    ')} ${w.channel === 'user_api' ? `key ${w.apiKeyPrefix}` : 'the Kash app'}`
    );
    print(`  ${style.dim('Transaction ')} ${w.transactionHash ?? '-'}`);
    if (
      w.destinationTransactionHash !== null &&
      w.destinationTransactionHash !== w.transactionHash
    ) {
      print(`  ${style.dim('Delivered in')} ${w.destinationTransactionHash}`);
    }
    if (w.errorMessage !== null) {
      print(`  ${style.dim('Error       ')} ${w.errorCode ?? ''} ${w.errorMessage}`);
    }
    print(`  ${style.dim('Created     ')} ${formatDate(w.createdAt)}`);
    const ended = w.completedAt ?? w.failedAt;
    if (ended !== null) print(`  ${style.dim('Ended       ')} ${formatDate(ended)}`);
  });
