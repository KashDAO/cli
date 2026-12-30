/**
 * `kash requests submit <requestId>` — submit a market request for review.
 *
 * The CLI's own quote-then-confirm flow, so a person at a terminal is held
 * to the price they saw:
 *
 *   1. read the quote and show it (seed, Kash's cover, what you pay,
 *      affordability, the launch, every blocker);
 *   2. refuse, with every blocker, when the quote says it is not
 *      submittable (`INCOMPLETE_RESPONSE` when it names no blocker);
 *   3. ask for confirmation, unless `--yes`;
 *   4. submit, echoing the quote's `sponsoredAtomic` and `youPayAtomic` as
 *      `expectedSponsoredAtomic` / `expectedYouPayAtomic`, so the API
 *      refuses the submit (`price` blocker) rather than charge more than
 *      was shown.
 *
 * Confirmation needs a terminal: without `--yes`, a run whose stdin is
 * not a TTY, or that asked for `--json` or `--quiet`, is refused before
 * any request (an agent passes `--yes`, having read `kash requests quote`).
 * Submitting moves no money; the seed is debited only once review
 * approves the request.
 */

import readline from 'node:readline/promises';

import { Command } from 'commander';

import { CliValidationError } from '../../errors.js';
import { buildClient } from '../../utils/client.js';
import { colorStatus, formatUsdcAtomicExact } from '../../utils/formatting.js';
import { accountOption, actsForAccount, readGlobals } from '../../utils/global-options.js';
import { withIdempotencyOptions, type IdempotencyFlags } from '../../utils/idempotency.js';
import { prepareMoneyRequest } from '../../utils/money-request.js';
import { nextCommand } from '../../utils/next-command.js';
import { log, print, printJson, style } from '../../utils/output.js';

import {
  LAUNCH_CHOICES,
  describeLaunch,
  incompleteQuoteError,
  parseLaunchChoice,
  renderQuote,
  submitBlockedError,
  toRequestCliError,
} from './shared.js';

type SubmitOptions = IdempotencyFlags & {
  launch?: string;
  yes?: boolean;
};

export const submitRequestCommand = withIdempotencyOptions(actsForAccount(new Command('submit')))
  .description('Quote a market request, confirm the price, and submit it for review.')
  .argument('<requestId>', 'market request UUID')
  .option(
    '--launch <mode>',
    `how the market launches: ${LAUNCH_CHOICES.join(' | ')} (default auto: keeps a launch already chosen, else announces from your X account when one is connected, else Kash only)`
  )
  .option(
    '-y, --yes',
    'submit at the quoted price without asking (required without a terminal, and with --json or --quiet)'
  )
  .addHelpText(
    'after',
    `
The submit carries the quoted cover and price: if either moved since the
quote, the API refuses it and nothing is charged. You pay only once review
approves the request.

Examples:
  $ kash requests submit 7c1d...                       # shows the quote, asks to confirm
  $ kash requests submit 7c1d... --launch kash_only
  $ kash requests submit 7c1d... --yes --json --quiet
`
  )
  .action(async (requestId: string, options: SubmitOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const launch = parseLaunchChoice(options.launch);
    const request = prepareMoneyRequest(cmd, {
      subject: 'the market request',
      done: 'submitted',
      check: ['requests', 'show', requestId],
      flags: options,
    });
    const { idempotencyKey } = request;
    const confirmed = options.yes === true;
    const interactive = process.stdin.isTTY === true && !globals.json && !globals.quiet;
    if (!confirmed && !interactive) {
      throw new CliValidationError(
        'Submitting needs your confirmation of the price, and this run cannot ask for it (no terminal, or --json/--quiet).',
        `Read the price with \`${nextCommand(['requests', 'quote', requestId])}\`, then re-run with --yes.`,
        'yes'
      );
    }
    const account = accountOption(globals);

    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      const quote = await client.marketRequests.quote(requestId, account);
      if (!globals.json) renderQuote(quote, launch);
      if (!quote.submittable) {
        // Not submittable always names why; an answer that does not is
        // incomplete, never "blocked" with nothing to fix.
        // A repeat of a submit that went through is blocked by its own success.
        throw request.refused(
          quote.blockers.length === 0
            ? incompleteQuoteError(requestId)
            : submitBlockedError(requestId, quote.blockers)
        );
      }
      // A submittable quote always carries its price (the SDK's type says so).
      const price = quote.sponsorship;
      if (!confirmed && !(await confirmPrice(price.youPayAtomic))) {
        log.info('Aborted. Nothing was submitted.');
        return;
      }

      await request.announce(globals);
      const result = await client.marketRequests
        .submit(
          requestId,
          {
            expectedSponsoredAtomic: price.sponsoredAtomic,
            expectedYouPayAtomic: price.youPayAtomic,
            ...(launch === undefined ? {} : { launch }),
          },
          { idempotencyKey, ...account }
        )
        .catch((cause: unknown) => {
          throw request.failed(cause, (refusal) => toRequestCliError(refusal, requestId));
        });
      const { submission } = result;

      if (globals.json) {
        printJson({
          ...submission,
          idempotentReplay: result.idempotentReplay,
          quoted: {
            sponsoredAtomic: price.sponsoredAtomic,
            youPayAtomic: price.youPayAtomic,
            quotedAt: quote.quotedAt,
          },
          idempotencyKey,
        });
        return;
      }

      log.success(
        `Market request ${submission.requestId} submitted for review${result.idempotentReplay ? ' (idempotent replay)' : ''}.`
      );
      print(`  ${style.dim('Status      ')} ${colorStatus(submission.status)}`);
      print(`  ${style.dim('Generation  ')} ${String(submission.generation)}`);
      print(`  ${style.dim('Fee payer   ')} ${submission.feePayer}`);
      print(
        `  ${style.dim('Kash covers ')} ${formatUsdcAtomicExact(submission.sponsoredAmountAtomic)}`
      );
      print(
        `  ${style.dim('You pay     ')} ${formatUsdcAtomicExact(submission.contributionAmountAtomic)} ${style.dim('(once review approves it)')}`
      );
      print(`  ${style.dim('Launch      ')} ${describeLaunch(submission.launch)}`);
      print(`  ${style.dim('Idem. key   ')} ${idempotencyKey}`);
      log.info(`Follow it with: ${nextCommand(['requests', 'watch', submission.requestId])}`);
    } catch (cause) {
      throw toRequestCliError(cause, requestId);
    }
  });

async function confirmPrice(youPayAtomic: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(
      `Submit for review? You pay ${formatUsdcAtomicExact(youPayAtomic)} once review approves it. [y/N] `
    );
    return answer.trim().toLowerCase().startsWith('y');
  } finally {
    rl.close();
  }
}
