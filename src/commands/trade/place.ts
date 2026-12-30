/**
 * Shared "place a trade" implementation for `buy` and `sell`.
 *
 * The two commands differ only in the `side` field, so the heavy
 * lifting — input validation, optional polling, 202-confirmation
 * rendering — lives here. The order's identity, and what is said when its
 * answer is lost, come from `utils/money-request.ts`: every trade carries a
 * `clientRequestId`, so repeating one never places a second.
 */

import ora from 'ora';

import { CliValidationError } from '../../errors.js';
import { buildClient } from '../../utils/client.js';
import { capitalize, colorStatus, formatUsdcDecimal, shortId } from '../../utils/formatting.js';
import { accountOption, parsePositiveInt } from '../../utils/global-options.js';
import {
  previewIdempotencyKey,
  withIdempotencyOptions,
  type IdempotencyFlags,
} from '../../utils/idempotency.js';
import {
  checkClientRequestId,
  prepareMoneyRequest,
  tradeClientRequestId,
} from '../../utils/money-request.js';
import { nextCommand } from '../../utils/next-command.js';
import { isQuiet, log, print, printJson, style } from '../../utils/output.js';
import { parseOutcomeIndex, validateUsdcDecimalShape } from '../../utils/trade-input.js';

import type { GlobalOptions } from '../../utils/global-options.js';
import type { KashClient, TradeCreateResult, TradeResource, TradeSide } from '@kashdao/sdk';
import type { Command } from 'commander';

export type PlaceTradeOptions = IdempotencyFlags & {
  outcome: string;
  amount: string;
  wait?: boolean;
  clientRequestId?: string;
  timeout?: string;
  pollInterval?: string;
  dryRun?: boolean;
};

export type PlaceTradeArgs = {
  marketId: string;
  side: TradeSide;
  options: PlaceTradeOptions;
  globals: GlobalOptions;
  /** The command as it was run, to show how to repeat it. */
  cmd: Command;
};

/** Register the options that name an order, shared by `buy` and `sell`. */
export function withOrderOptions(cmd: Command): Command {
  return withIdempotencyOptions(cmd).option(
    '--client-request-id <id>',
    'your own id for this order: with the same id it is placed once, however often it is sent (default: a new id, printed before the order is sent)'
  );
}

export async function placeTrade({
  marketId,
  side,
  options,
  globals,
  cmd,
}: PlaceTradeArgs): Promise<void> {
  const json = globals.json;
  // marketId is enforced as a required positional by Commander; no
  // defensive check needed here. Same for --outcome / --amount, which
  // are `requiredOption`s — but we re-validate their *values* (range,
  // format) below since Commander only enforces presence.
  // Markets carry 2-100 outcomes, so a valid outcome index is in
  // [0, 99]. Bouncing out-of-range values here
  // gives the agent INVALID_INPUT with a clear field name, instead of
  // a server-side `KashValidationError` half a round-trip later.
  const outcomeIndex = parseOutcomeIndex(options.outcome);
  const amount = options.amount?.trim();
  if (!amount) {
    throw new CliValidationError(
      '--amount is required.',
      'Use a USDC decimal like "10" or "12.50".'
    );
  }
  // Shape-only validator — the decimal string goes to the SDK verbatim
  // rather than converted to atomic units, so only the shape is pinned.
  validateUsdcDecimalShape(amount, 'amount');
  checkClientRequestId(options.clientRequestId);

  const timeoutMs = options.timeout ? parsePositiveInt(options.timeout, 'timeout') : 60_000;
  const pollIntervalMs = options.pollInterval
    ? parsePositiveInt(options.pollInterval, 'poll-interval')
    : 2_000;

  // --dry-run short-circuits before the network call. We still validate
  // inputs (above) and show the key and id the flags name. Crucially,
  // we do NOT instantiate the SDK client — `buildClient` would fail on
  // a missing API key, but a dry-run preview should work without auth
  // so agents can plan trades against an unconfigured profile.
  if (options.dryRun === true) {
    const idempotencyKey = previewIdempotencyKey(options);
    const clientRequestId =
      options.clientRequestId ??
      (idempotencyKey === null ? undefined : tradeClientRequestId(idempotencyKey));
    const wouldSend = {
      marketId,
      outcomeIndex,
      amount,
      side,
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
    };
    const envelope = {
      wouldSend,
      idempotencyKey,
      endpoint: { method: 'POST' as const, path: '/v1/trades' as const },
    };
    if (json) {
      printJson(envelope);
      return;
    }
    print('');
    print(style.bold('Dry run — no request sent.'));
    print(`  ${style.dim('Endpoint   ')} POST /v1/trades`);
    print(`  ${style.dim('Market     ')} ${marketId}`);
    print(`  ${style.dim('Side       ')} ${side}`);
    print(`  ${style.dim('Outcome    ')} ${String(outcomeIndex)}`);
    print(`  ${style.dim('Amount     ')} ${amount} USDC`);
    print(`  ${style.dim('Client req ')} ${clientRequestId ?? '(made when it is sent)'}`);
    if (idempotencyKey !== null) {
      print(`  ${style.dim('Idem. key  ')} ${idempotencyKey}`);
    }
    print('');
    print(style.dim('Re-run without --dry-run to submit.'));
    return;
  }

  const request = prepareMoneyRequest(cmd, {
    subject: 'the trade',
    done: 'placed',
    check: ['trade', 'list'],
    isTrade: true,
    flags: options,
  });
  const { idempotencyKey, clientRequestId } = request;
  const { client } = await buildClient({ requireAuth: true, globals });
  let response: TradeCreateResult;
  await request.announce(globals);
  try {
    response = await client.trades.create(
      {
        marketId,
        outcomeIndex,
        amount,
        side,
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
      },
      { idempotencyKey, ...accountOption(globals) }
    );
  } catch (cause) {
    throw request.failed(cause);
  }

  const follow = nextCommand(['trade', 'status', response.id, '--poll']);

  // The flat result (TradeResource + idempotent + optional confirmation) —
  // see SDK's `TradeCreateResult`.
  if (response.confirmation) {
    if (json) {
      printJson({ ...response, idempotencyKey });
      return;
    }
    log.warn(
      `High-value trade — server returned 202. Confirm with \`${nextCommand(['trade', 'confirm', response.id])} <token>\`.`
    );
    print(`  ${style.dim('Trade id   ')} ${response.id}`);
    print(`  ${style.dim('Status     ')} ${colorStatus(response.status)}`);
    print(`  ${style.dim('Token      ')} ${response.confirmation.token}`);
    print(`  ${style.dim('Expires    ')} ${response.confirmation.expiresAt}`);
    return;
  }

  if (!options.wait) {
    if (json) {
      printJson({ ...response, idempotencyKey });
      return;
    }
    log.success(
      `${capitalize(side)} accepted${response.idempotent ? ' (idempotent replay)' : ''}: ${shortId(response.id)}`
    );
    print(`  ${style.dim('Trade id   ')} ${response.id}`);
    print(`  ${style.dim('Status     ')} ${colorStatus(response.status)}`);
    print(`  ${style.dim('Amount     ')} ${formatUsdcDecimal(response.amount)}`);
    log.info(`Follow it to completion with: ${follow}`);
    return;
  }

  // --wait: poll until terminal. The trade exists by now, so a poll that
  // ends first says so, with the id to follow, rather than fail as a trade
  // that was not placed.
  let completed: TradeResource;
  try {
    completed = await waitForCompletion(client, response, {
      timeoutMs,
      pollIntervalMs,
      json,
      account: globals.account,
    });
  } catch (cause) {
    if (json) {
      printJson({
        id: response.id,
        status: response.status,
        waited: false,
        partial: true,
        idempotencyKey,
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
      });
    }
    throw request.notFinished(cause, {
      id: response.id,
      command: follow,
    });
  }

  if (json) {
    printJson({ ...completed, idempotent: response.idempotent, waited: true, idempotencyKey });
    return;
  }
  renderTerminal(completed);
}

async function waitForCompletion(
  client: KashClient,
  initial: TradeResource,
  opts: { timeoutMs: number; pollIntervalMs: number; json: boolean; account: string | undefined }
): Promise<TradeResource> {
  // Wire SIGINT/SIGTERM to abort the in-flight poll cleanly. The
  // shape mirrors `trade status --poll`: register on entry, unwire
  // in the finally block. Without this, Ctrl-C during a 60s wait
  // leaves the in-flight HTTP request stranded — process tear-down
  // works via the global SIGPIPE handler but the SDK fetch never
  // sees the cancellation.
  const ac = new AbortController();
  const onSig = (): void => ac.abort();
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  try {
    if (opts.json || isQuiet()) {
      return await client.trades.waitForCompletion(initial.id, {
        timeoutMs: opts.timeoutMs,
        pollIntervalMs: opts.pollIntervalMs,
        signal: ac.signal,
        ...(opts.account === undefined ? {} : { account: opts.account }),
      });
    }
    const spinner = ora({
      text: `Waiting for trade ${shortId(initial.id)}…`,
      stream: process.stderr,
    }).start();
    try {
      const completed = await client.trades.waitForCompletion(initial.id, {
        timeoutMs: opts.timeoutMs,
        pollIntervalMs: opts.pollIntervalMs,
        signal: ac.signal,
        ...(opts.account === undefined ? {} : { account: opts.account }),
        onStatus: (trade) => {
          spinner.text = `Trade ${shortId(trade.id)} — status: ${trade.status}`;
        },
      });
      if (completed.status === 'completed') {
        spinner.succeed(`Trade ${shortId(completed.id)} completed.`);
      } else {
        spinner.fail(`Trade ${shortId(completed.id)} ${completed.status}.`);
      }
      return completed;
    } catch (cause) {
      spinner.fail('Polling stopped.');
      throw cause;
    }
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
  }
}

function renderTerminal(trade: TradeResource): void {
  print('');
  print(`  ${style.dim('Trade id   ')} ${trade.id}`);
  print(`  ${style.dim('Status     ')} ${colorStatus(trade.status)}`);
  print(`  ${style.dim('Amount     ')} ${formatUsdcDecimal(trade.amount)}`);
  // Use explicit null checks for nullable fields rather than truthy
  // checks. `if (trade.errorMessage)` would silently hide a literal
  // empty-string error (`""`), which the API can return for "errored
  // but with no human message." Same for `tokensOut`/`txHash`: `"0"`
  // is a valid string but `Boolean("0") === true`, so truthy checks
  // happen to work today but are accidentally correct.
  if (trade.txHash !== null) {
    print(`  ${style.dim('Tx hash    ')} ${trade.txHash}`);
  }
  if (trade.tokensOut !== null) {
    print(`  ${style.dim('Tokens out ')} ${trade.tokensOut}`);
  }
  if (trade.errorMessage !== null || trade.errorCode !== null) {
    print(
      `  ${style.dim('Error      ')} [${trade.errorCode ?? 'UNKNOWN'}] ${trade.errorMessage ?? ''}`
    );
    log.info(`Inspect the full timeline: ${nextCommand(['trace', trade.correlationId])}`);
  }
}

// `parseOutcomeIndex` and `validateUsdcDecimalShape` live in
// `utils/trade-input.ts`, shared with `kash quote` and `kash redeem`.
