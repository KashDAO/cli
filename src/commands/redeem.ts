/**
 * `kash redeem <marketId> --outcome <index>` — redeem a settled position.
 *
 * When a market resolves (or is cancelled), winning tokens stay in the
 * wallet until a redemption is requested; nothing claims them
 * automatically. This wraps `POST /v1/redemptions` via
 * `client.redemptions.create`. The
 * request is accepted synchronously and the payout executes afterwards.
 *
 * The key, and what is said when the answer is lost, come from
 * `utils/money-request.ts`. The API keeps one redemption per position, so
 * asking again never pays twice, whatever the key.
 *
 * Requires the `trades:write` scope.
 */

import { Command } from 'commander';

import { buildClient } from '../utils/client.js';
import { formatWad } from '../utils/formatting.js';
import { accountOption, actsForAccount, readGlobals } from '../utils/global-options.js';
import {
  previewIdempotencyKey,
  withIdempotencyOptions,
  type IdempotencyFlags,
} from '../utils/idempotency.js';
import { prepareMoneyRequest } from '../utils/money-request.js';
import { log, print, printJson, style } from '../utils/output.js';
import { parseOutcomeIndex } from '../utils/trade-input.js';

type RedeemOptions = IdempotencyFlags & {
  outcome?: string;
  dryRun?: boolean;
};

const ENDPOINT = { method: 'POST' as const, path: '/v1/redemptions' as const };

export const redeemCommand = withIdempotencyOptions(actsForAccount(new Command('redeem')))
  .description(
    "Redeem a settled position: a resolved market's winning outcome, or a cancelled market's refund."
  )
  .argument('<marketId>', 'market UUID')
  .requiredOption('-o, --outcome <index>', 'outcome index to redeem (0-based)')
  .option(
    '--dry-run',
    'preview the request without sending — emits the would-be body and resolved headers'
  )
  .addHelpText(
    'after',
    `
Redeeming again for a position that already has a request returns that request:
the same id. POSITION_NOT_CLAIMABLE means the position cannot be
redeemed (unresolved market, losing outcome, already redeemed) OR a previous
redemption for it failed and must be cleared by support; the message says which.

Examples:
  $ kash redeem 9f0b... --outcome 0
  $ kash redeem 9f0b... --outcome 1 --json --quiet
  $ kash redeem 9f0b... --outcome 0 --dry-run --json
`
  )
  .action(async (marketId: string, options: RedeemOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const outcomeIndex = parseOutcomeIndex(options.outcome);

    // --dry-run validates and resolves the key the flags name, then stops before building
    // a client, so a preview works against an unconfigured profile.
    if (options.dryRun === true) {
      const idempotencyKey = previewIdempotencyKey(options);
      const envelope = {
        wouldSend: { marketId, outcomeIndex },
        idempotencyKey,
        endpoint: ENDPOINT,
      };
      if (globals.json) {
        printJson(envelope);
        return;
      }
      print('');
      print(style.bold('Dry run — no request sent.'));
      print(`  ${style.dim('Endpoint   ')} ${ENDPOINT.method} ${ENDPOINT.path}`);
      print(`  ${style.dim('Market     ')} ${marketId}`);
      print(`  ${style.dim('Outcome    ')} ${String(outcomeIndex)}`);
      print(`  ${style.dim('Idem. key  ')} ${idempotencyKey ?? '(made when it is sent)'}`);
      print('');
      print(style.dim('Re-run without --dry-run to submit.'));
      return;
    }

    const request = prepareMoneyRequest(cmd, {
      subject: 'the redemption',
      done: 'requested',
      check: 'kash portfolio positions',
      flags: options,
    });
    const { idempotencyKey } = request;
    const { client } = await buildClient({ requireAuth: true, globals });
    let redemption;
    await request.announce(globals);
    try {
      redemption = await client.redemptions.create(
        { marketId, outcomeIndex },
        { idempotencyKey, ...accountOption(globals) }
      );
    } catch (cause) {
      throw request.failed(cause);
    }

    if (globals.json) {
      printJson({ ...redemption, idempotencyKey });
      return;
    }

    if (redemption.idempotent) {
      log.info(`A redemption was already requested for this position (${redemption.id}).`);
    } else {
      log.success(`Redemption ${redemption.id} requested.`);
    }
    print(`  ${style.dim('Kind       ')} ${redemption.kind}`);
    print(`  ${style.dim('Shares     ')} ${formatWad(redemption.sharesWad)}`);
    print(`  ${style.dim('Status     ')} ${redemption.status}`);
    print(`  ${style.dim('Idem. key  ')} ${idempotencyKey}`);
  });
