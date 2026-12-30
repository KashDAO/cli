/**
 * What the `kash conversations` commands share: their error mapping and
 * the human renderers of a conversation's state and transcript turns.
 */

import { isMarketContentRefusal } from '@kashdao/sdk/market-conversations';

import { CliError } from '../../errors.js';
import { toAccountResourceCliError } from '../../utils/account-resource-errors.js';
import { colorStatus, formatDate } from '../../utils/formatting.js';
import { nextCommand } from '../../utils/next-command.js';
import { log, print, style } from '../../utils/output.js';

import type {
  MarketConversationState,
  MarketConversationTurn,
} from '@kashdao/sdk/market-conversations';

/**
 * Map an error from a `kash conversations` command. A content refusal
 * (`422 MARKET_CONTENT_REFUSED`) keeps its rule; a 404 and a 409 get the
 * advice of `toAccountResourceCliError`.
 */
export function toConversationCliError(
  cause: unknown,
  conversationId: string | undefined
): CliError {
  if (isMarketContentRefusal(cause)) {
    return new CliError(cause.message, {
      code: 'INVALID_INPUT',
      suggestion: `Kash does not draft markets on this (rule: ${cause.extensions.reason}). Rephrase the idea and send it again.`,
      ...(cause.requestId === undefined ? {} : { requestId: cause.requestId }),
      cause,
    });
  }
  return toAccountResourceCliError(
    cause,
    conversationId === undefined
      ? undefined
      : nextCommand(['conversations', 'show', conversationId])
  );
}

/** Render a conversation's state (`kash conversations show`). */
export function renderState(state: MarketConversationState): void {
  print('');
  print(`  ${style.dim('Conversation ')} ${state.id}`);
  print(`  ${style.dim('Status       ')} ${colorStatus(state.status)}`);
  if (state.queuePosition !== null) {
    print(`  ${style.dim('Queue        ')} ${String(state.queuePosition)} ahead`);
  }
  if (state.estimatedWaitSeconds !== null) {
    print(`  ${style.dim('Est. wait    ')} about ${String(state.estimatedWaitSeconds)}s`);
  }
  if (state.latestMessage !== null) {
    print(
      `  ${style.dim('Latest msg   ')} ${state.latestMessage.id} (${state.latestMessage.status}, ${formatDate(state.latestMessage.createdAt)})`
    );
  }
  print(`  ${style.dim('Started      ')} ${formatDate(state.createdAt)}`);
  print('');
  hintDraft(state);
}

/** Point at the market request once the conversation has drafted one. */
export function hintDraft(state: MarketConversationState): void {
  if (state.marketRequestId === null) return;
  if (state.readyToPublish) {
    log.info(
      `Draft ready: market request ${state.marketRequestId}. See the price with: ${nextCommand(['requests', 'quote', state.marketRequestId])}`
    );
  } else {
    log.info(`Market request ${state.marketRequestId} (not ready to submit yet).`);
  }
}

/** Render transcript turns, oldest first. */
export function renderTurns(turns: readonly MarketConversationTurn[]): void {
  for (const turn of turns) {
    const revised = turn.revision > 1 ? style.dim(` (revision ${String(turn.revision)})`) : '';
    print(`${style.bold(`[${String(turn.turnNumber)}] ${turn.role}`)}${revised}`);
    print(turn.content);
    print('');
  }
}
