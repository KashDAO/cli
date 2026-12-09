/**
 * `kash requests` — follow and submit the market requests your market
 * conversations drafted (preview).
 *
 * A market request is the draft a conversation produced (`kash
 * conversations show <id>` names it once it exists). Read its price with
 * `quote`, submit it with `submit` (you pay, exactly as in the Kash app;
 * the seed is debited only once review approves it), and follow it with
 * `show` or `watch` until it is live. After `changes_requested`, send
 * another message to the same conversation and submit again.
 *
 * Every subcommand needs the `markets:write` scope and acts for an account:
 * a partner key names the user with the global `--account <id>`.
 */

import { Command } from 'commander';

import { listRequestsCommand } from './list.js';
import { quoteRequestCommand } from './quote.js';
import { showRequestCommand } from './show.js';
import { submitRequestCommand } from './submit.js';
import { watchRequestCommand } from './watch.js';
import { withdrawRequestCommand } from './withdraw.js';

export const requestsCommand = new Command('requests')
  .description('Quote, submit and follow market requests (preview; markets:write scope).')
  .addCommand(listRequestsCommand)
  .addCommand(showRequestCommand)
  .addCommand(quoteRequestCommand)
  .addCommand(submitRequestCommand)
  .addCommand(withdrawRequestCommand)
  .addCommand(watchRequestCommand);
