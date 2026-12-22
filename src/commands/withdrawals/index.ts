/**
 * `kash withdrawals`: the account's withdrawals, whichever channel asked for
 * them (the Kash app or an API key). Needs a user key with `portfolio:read`.
 * Withdraw with `kash withdraw`.
 */

import { Command } from 'commander';

import { getWithdrawalCommand } from './get.js';
import { listWithdrawalsCommand } from './list.js';

export const withdrawalsCommand = new Command('withdrawals')
  .description("List and read the account's withdrawals.")
  .addCommand(listWithdrawalsCommand, { isDefault: true })
  .addCommand(getWithdrawalCommand);
