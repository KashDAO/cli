/**
 * `kash withdraw <amount> --to <address>`: withdraw the account's USDC to an
 * address, with a user API key holding `withdrawals:write`.
 *
 * Quotes first (`GET /v1/withdrawals/quote`) and shows what would leave and
 * arrive, then asks: without a terminal, or with `--json` / `--quiet`, it
 * needs `--yes` and sends nothing otherwise. A quote that names a refusal
 * stops here, before anything is sent. The withdrawal is created with an
 * `Idempotency-Key` shown before it is sent, so a run whose answer was lost
 * is repeated, not doubled, by re-running with that key
 * (`utils/money-request.ts`); then the command waits for the withdrawal to
 * finish unless `--no-wait`.
 *
 * With `--idempotency-key`, or as a later attempt of `kash with-retry`, the
 * run repeats an earlier one, whose replay answers the withdrawal the key
 * already made. A key whose first request was never recorded makes the
 * withdrawal now, so the fee and what arrives are still shown, and it still
 * asks or needs `--yes`. But the quote only informs: it counts the earlier
 * withdrawal's own held debit and could refuse (the daily limit, the balance)
 * a withdrawal that exists. So its refusal, failure or slowness never stops
 * the send.
 *
 * The amount is decimal USDC, converted to atomic units exactly (no floating
 * point).
 */

import readline from 'node:readline/promises';

import { Command } from 'commander';
import ora from 'ora';

import { CliValidationError, toCliError } from '../errors.js';
import { buildClient } from '../utils/client.js';
import { formatAddress, formatUsdcAtomicExact } from '../utils/formatting.js';
import { parsePositiveInt, readGlobals } from '../utils/global-options.js';
import { withIdempotencyOptions, type IdempotencyFlags } from '../utils/idempotency.js';
import { prepareMoneyRequest } from '../utils/money-request.js';
import { nextCommand } from '../utils/next-command.js';
import { isQuiet, log, print, printJson, style } from '../utils/output.js';
import { decimalToAtomicUsdc, USDC_DECIMAL_REGEX } from '../utils/trade-input.js';
import { quoteRefusalError, withdrawalError } from '../withdrawal-refusals.js';

import type { WithdrawalQuote, WithdrawalResource } from '@kashdao/sdk/money';

/** How long a repeat waits for a quote that only informs. */
const REPEAT_QUOTE_TIMEOUT_MS = 5_000;

type WithdrawOptions = IdempotencyFlags & {
  to?: string;
  network?: string;
  yes?: boolean;
  wait?: boolean;
  timeout?: string;
};

export const withdrawCommand = withIdempotencyOptions(new Command('withdraw'))
  .description(
    "Withdraw the account's USDC to an address (an agent account's key with withdrawals:write)."
  )
  .argument('<amount>', 'USDC to withdraw, as a decimal (e.g. 25 or 12.5): what leaves the balance')
  .requiredOption('--to <address>', 'the destination address')
  .option(
    '--network <network>',
    'the destination network: solana, or one reached through the bridge',
    'solana'
  )
  .option(
    '-y, --yes',
    'withdraw without asking (required without a terminal, and with --json or --quiet)'
  )
  .option('--no-wait', 'return once the withdrawal is accepted, without waiting for it to finish')
  .option('--timeout <seconds>', 'how long to wait for the withdrawal to finish (default 600)')
  .addHelpText(
    'after',
    `
The network fee, and through the bridge its cost, come out of the amount:
the quote shows the least that arrives. A withdrawal cannot be cancelled once
it is sent.

With --idempotency-key it repeats an earlier withdrawal, or makes a new one if
that key has made none. The quote then only informs: it shows what applies to a
new withdrawal, never stops the send, and waits at most 5 seconds. With --json,
quote is null when there is none and quoteUnavailable says why.

The Idempotency-Key is printed before the withdrawal is sent. If the answer is
lost (exit 3), it may have been made: run the command the error prints, which
repeats the same withdrawal, or look with \`kash withdrawals list\`.

Examples:
  $ kash withdraw 25 --to 9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin
  $ kash withdraw 10.5 --to 0xAbC... --network base --yes --json --quiet
`
  )
  .action(async (rawAmount: string, options: WithdrawOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const amountAtomic = parseWithdrawAmount(rawAmount);
    const address = options.to ?? '';
    const network = options.network ?? 'solana';
    const request = prepareMoneyRequest(cmd, {
      subject: 'the withdrawal',
      done: 'made',
      check: ['withdrawals', 'list'],
      flags: options,
    });
    const { idempotencyKey } = request;
    const timeoutMs =
      options.timeout === undefined
        ? undefined
        : parsePositiveInt(options.timeout, 'timeout') * 1000;
    const confirmed = options.yes === true;
    const interactive = process.stdin.isTTY === true && !globals.json && !globals.quiet;
    if (!confirmed && !interactive) {
      throw new CliValidationError(
        'A withdrawal moves USDC out of the account, and this run cannot ask you to confirm (no terminal, or --json/--quiet).',
        'Re-run with --yes.',
        'yes'
      );
    }

    const { client } = await buildClient({ requireAuth: true, globals }).catch((cause: unknown) => {
      throw toCliError(cause);
    });
    let quote: WithdrawalQuote | null = null;
    let quoteUnavailable: string | undefined;
    if (request.repeats) {
      try {
        quote = await client.withdrawals.quote(
          { amountAtomic, network, address },
          { timeoutMs: REPEAT_QUOTE_TIMEOUT_MS, maxRetries: 0 }
        );
      } catch (cause) {
        quoteUnavailable = toCliError(cause).code;
      }
      if (!globals.json) {
        renderRepeat(idempotencyKey, amountAtomic, network, address);
        renderRepeatQuote(quote, quoteUnavailable);
      }
    } else {
      try {
        quote = await client.withdrawals.quote({ amountAtomic, network, address });
      } catch (cause) {
        throw withdrawalError(cause);
      }
      if (quote.refusal !== null) throw quoteRefusalError(quote.refusal);
      if (!globals.json) renderQuote(quote, network, address);
    }
    if (!confirmed && !(await confirmWithdrawal())) {
      log.info('Aborted. Nothing was withdrawn.');
      return;
    }

    let withdrawal: WithdrawalResource;
    let outcome: string;
    await request.announce(globals);
    try {
      const created = await client.withdrawals.create(
        { amountAtomic, destination: { network, address } },
        { idempotencyKey }
      );
      withdrawal = created.withdrawal;
      outcome = created.outcome;
    } catch (cause) {
      throw request.failed(cause, (refusal) => withdrawalError(refusal, request));
    }
    if (outcome === 'existing' && !globals.json) {
      log.info(`An earlier request with this key made withdrawal ${withdrawal.withdrawalId}.`);
    }

    if (options.wait !== false) {
      const spinner =
        globals.json || isQuiet()
          ? undefined
          : ora({ text: `Withdrawal ${withdrawal.status}…`, stream: process.stderr }).start();
      try {
        withdrawal = await client.withdrawals.waitFor(withdrawal.withdrawalId, {
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          onStatus: (current) => {
            if (spinner !== undefined) spinner.text = `Withdrawal ${current.status}…`;
          },
        });
      } catch (cause) {
        const id = withdrawal.withdrawalId;
        throw request.notFinished(cause, { id, command: nextCommand(['withdrawals', 'get', id]) });
      } finally {
        spinner?.stop();
      }
    }

    if (globals.json) {
      printJson({
        withdrawal,
        outcome,
        idempotencyKey,
        quote,
        ...(quoteUnavailable === undefined ? {} : { quoteUnavailable }),
      });
      return;
    }
    renderOutcome(withdrawal);
  });

/** Parse `<amount>`: decimal USDC with up to 6 fractional digits, above zero, as atomic units. */
export function parseWithdrawAmount(raw: string): string {
  if (!USDC_DECIMAL_REGEX.test(raw)) {
    throw new CliValidationError(
      '<amount> must be USDC as a decimal with up to 6 fractional digits.',
      `Got "${raw}". For example 25, 12.5 or 0.000001.`,
      'amount'
    );
  }
  const atomic = decimalToAtomicUsdc(raw, 'amount');
  if (atomic <= 0n) {
    throw new CliValidationError('<amount> must be more than zero.', undefined, 'amount');
  }
  return atomic.toString();
}

function renderQuote(quote: WithdrawalQuote, network: string, address: string): void {
  const usdc = (atomic: string | null): string =>
    atomic === null ? 'n/a' : formatUsdcAtomicExact(atomic);
  print('');
  print(`  ${style.dim('Withdraw        ')} ${usdc(quote.amountAtomic)}`);
  print(`  ${style.dim('To              ')} ${formatAddress(address, 10, 8)} on ${network}`);
  print(`  ${style.dim('Route           ')} ${quote.route}`);
  print(`  ${style.dim('Max network fee ')} ${usdc(quote.maxNetworkFeeAtomic)}`);
  if (quote.route !== 'solana_transfer') {
    print(`  ${style.dim('Max bridge cost ')} ${usdc(quote.maxBridgeCostAtomic)}`);
  }
  print(`  ${style.dim('Arrives at least')} ${usdc(quote.minimumDeliveredAtomic)}`);
  print(`  ${style.dim('Available       ')} ${usdc(quote.availableAtomic)}`);
  print(`  ${style.dim('Daily room left ')} ${usdc(quote.dailyRemainingAtomic)}`);
  print('');
}

/** What a repeat with `--idempotency-key` will do: the create's replay decides. */
function renderRepeat(key: string, amountAtomic: string, network: string, address: string): void {
  print('');
  print(`  ${style.dim('Repeat          ')} the withdrawal made with key ${key}`);
  print(`  ${style.dim('Withdraw        ')} ${formatUsdcAtomicExact(amountAtomic)}`);
  print(`  ${style.dim('To              ')} ${formatAddress(address, 10, 8)} on ${network}`);
  print(
    `  ${style.dim('                ')} If no withdrawal was made with this key, this makes it now.`
  );
  print('');
}

/** What a new withdrawal would cost now, or that nobody can say. */
function renderRepeatQuote(quote: WithdrawalQuote | null, unavailable: string | undefined): void {
  if (quote === null) {
    print(
      `  There is no quote (${unavailable ?? 'UNEXPECTED'}): the fee and what arrives are not known.`
    );
    print('');
    return;
  }
  const usdc = (atomic: string | null): string =>
    atomic === null ? 'not known' : formatUsdcAtomicExact(atomic);
  const { maxNetworkFeeAtomic: fee, maxBridgeCostAtomic: bridge } = quote;
  const cost = fee === null || bridge === null ? null : (BigInt(fee) + BigInt(bridge)).toString();
  print('  If this makes a new withdrawal (a repeat keeps the figures of the first):');
  print(`  ${style.dim('Fees at most    ')} ${usdc(cost)}`);
  print(`  ${style.dim('Arrives at least')} ${usdc(quote.minimumDeliveredAtomic)}`);
  if (quote.refusal !== null) {
    print(`  Kash would refuse a new withdrawal now: ${quote.refusal.detail}`);
  }
  print('');
}

function renderOutcome(withdrawal: WithdrawalResource): void {
  const id = withdrawal.withdrawalId;
  if (withdrawal.status === 'completed') {
    log.success(`Withdrawal ${id} completed.`);
  } else if (withdrawal.status === 'failed' || withdrawal.status === 'cancelled') {
    const reason = withdrawal.errorCode === null ? '' : ` (${withdrawal.errorCode})`;
    log.warn(
      `Withdrawal ${id} ${withdrawal.status}${reason}: ${withdrawal.errorMessage ?? 'no reason given'}.`
    );
    if (withdrawal.errorCode === 'bridge_refunded') {
      log.info("The USDC came back to the account's Solana wallet.");
    }
  } else {
    log.success(`Withdrawal ${id} accepted (${withdrawal.status}).`);
    log.info(`Follow it with: ${nextCommand(['withdrawals', 'get', id])}`);
  }
  if (withdrawal.transactionHash !== null) {
    print(`  ${style.dim('Transaction')} ${withdrawal.transactionHash}`);
  }
  if (
    withdrawal.destinationTransactionHash !== null &&
    withdrawal.destinationTransactionHash !== withdrawal.transactionHash
  ) {
    print(`  ${style.dim('Delivered by')} ${withdrawal.destinationTransactionHash}`);
  }
  if (withdrawal.deliveredAmountAtomic !== null) {
    print(
      `  ${style.dim('Delivered  ')} ${formatUsdcAtomicExact(withdrawal.deliveredAmountAtomic)}`
    );
  } else if (withdrawal.status === 'completed' && withdrawal.minimumDeliveredAtomic !== null) {
    // The bridge reports no delivered amount: its quote's guaranteed minimum is what is known.
    print(
      `  ${style.dim('Delivered at least')} ${formatUsdcAtomicExact(withdrawal.minimumDeliveredAtomic)}`
    );
  }
}

async function confirmWithdrawal(): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question('Withdraw? This cannot be undone. [y/N] ');
    return answer.trim().toLowerCase().startsWith('y');
  } finally {
    rl.close();
  }
}
