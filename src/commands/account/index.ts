/**
 * `kash account`: the calling key's own account.
 *
 * `show` (who operates it, its deposit address), `events` (every change to
 * its keys), `usage` (per-key telemetry) and `rotate-secret` (an agent
 * account's secret). Its keys are under `kash keys`.
 */

import { Command } from 'commander';

import { accountEventsCommand } from './events.js';
import { rotateAccountSecretCommand } from './rotate-secret.js';
import { showAccountCommand } from './show.js';
import { usageCommand } from './usage.js';

export const accountCommand = new Command('account')
  .description(
    'Your account: who operates it, its deposit address, key events, usage and its secret.'
  )
  .addCommand(showAccountCommand)
  .addCommand(accountEventsCommand)
  .addCommand(usageCommand)
  .addCommand(rotateAccountSecretCommand);
