/**
 * `kash conversations` — draft a market with Kash's assistant (preview).
 *
 * Start a conversation, send it your idea, and wait for the reply; once
 * the assistant has drafted a market, `show` names its market request,
 * which `kash requests` quotes and submits. Every subcommand needs the
 * `markets:write` scope and acts for an account: a partner key names the
 * user with the global `--account <id>`.
 */

import { Command } from 'commander';

import { listConversationsCommand } from './list.js';
import { messagesCommand } from './messages.js';
import { sendCommand } from './send.js';
import { showConversationCommand } from './show.js';
import { startCommand } from './start.js';

export const conversationsCommand = new Command('conversations')
  .description('Draft a market in a conversation with Kash (preview; markets:write scope).')
  .addCommand(startCommand)
  .addCommand(sendCommand)
  .addCommand(showConversationCommand)
  .addCommand(messagesCommand)
  .addCommand(listConversationsCommand);
