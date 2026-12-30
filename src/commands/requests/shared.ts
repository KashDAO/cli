/**
 * What the `kash requests` commands share: their error mapping, the
 * `--launch` parser and the human renderers of a request and a quote.
 *
 * Amounts are atomic USDC digit strings on the wire and stay so in
 * `--json`; human output shows them at full precision
 * (`formatUsdcAtomicExact`), because a person confirms a price from it.
 * A status, launch mode or poster this CLI does not know is printed as the
 * API sent it.
 */

import { isMarketRequestSubmitBlocked } from '@kashdao/sdk/market-requests';

import { CliError, CliValidationError } from '../../errors.js';
import { toAccountResourceCliError } from '../../utils/account-resource-errors.js';
import { colorStatus, formatDate, formatUsdcAtomicExact } from '../../utils/formatting.js';
import { nextCommand } from '../../utils/next-command.js';
import { print, style } from '../../utils/output.js';

import type {
  MarketRequestBlocker,
  MarketRequestLaunch,
  MarketRequestLaunchChoice,
  MarketRequestQuote,
  MarketRequestResource,
  MarketRequestSummary,
} from '@kashdao/sdk/market-requests';

/** The `--launch` values, in the order help lists them. */
export const LAUNCH_CHOICES: readonly MarketRequestLaunchChoice[] = [
  'auto',
  'kash_and_x',
  'kash_only',
];

/** Parse `--launch`; `undefined` leaves the API's default (`auto`). */
export function parseLaunchChoice(raw: string | undefined): MarketRequestLaunchChoice | undefined {
  if (raw === undefined) return undefined;
  const match = LAUNCH_CHOICES.find((choice) => choice === raw);
  if (match === undefined) {
    throw new CliValidationError(
      `--launch must be one of ${LAUNCH_CHOICES.join(', ')}.`,
      `Got "${raw}". auto keeps a launch already chosen, else announces from your X account when one is connected and launches on Kash only when none is.`,
      'launch'
    );
  }
  return match;
}

/**
 * The `SUBMIT_BLOCKED` error for a request whose quote or submit lists
 * blockers. The message names every blocker, so an agent reading only the
 * `--json` error envelope still sees what to fix. Never called with an empty
 * list: a quote that is not submittable and names no blocker is
 * {@link incompleteQuoteError}, and `isMarketRequestSubmitBlocked` refuses a
 * 422 without blockers.
 */
export function submitBlockedError(
  requestId: string,
  blockers: readonly MarketRequestBlocker[],
  options: {
    readonly retryAfterMs?: number;
    readonly requestId?: string;
    readonly cause?: unknown;
  } = {}
): CliError {
  const reasons = blockers.map((b) =>
    b.suggestion === null ? b.message : `${b.message} (${b.suggestion})`
  );
  const retryable = blockers.length > 0 && blockers.every((b) => b.retryable);
  return new CliError(`Market request ${requestId} cannot be submitted: ${reasons.join('; ')}`, {
    code: 'SUBMIT_BLOCKED',
    suggestion: retryable
      ? 'Waiting clears it: quote again shortly.'
      : 'Fix each blocker (continue the conversation, top up, or change the seed), then quote again.',
    ...(options.retryAfterMs === undefined ? {} : { retryAfterMs: options.retryAfterMs }),
    ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
    ...(options.cause === undefined ? {} : { cause: options.cause }),
  });
}

/**
 * The `INCOMPLETE_RESPONSE` error for a quote that is not submittable and
 * names no blocker saying why. Nothing was submitted; the answer, not the
 * request, is at fault, so it never reads as a blocked submit. (A
 * submittable quote without its price cannot reach here: the SDK refuses it
 * when it parses.)
 */
export function incompleteQuoteError(requestId: string): CliError {
  return new CliError(
    `The API's quote for market request ${requestId} was incomplete: it did not say what blocks the submit. Nothing was submitted.`,
    {
      code: 'INCOMPLETE_RESPONSE',
      suggestion: `Quote again shortly (\`${nextCommand(['requests', 'quote', requestId])}\`). If it keeps happening, report it with this request id.`,
    }
  );
}

/**
 * Map an error from a `kash requests` command. A refused submit keeps its
 * blockers (`SUBMIT_BLOCKED`); a 404 and a 409 get the advice of
 * `toAccountResourceCliError`.
 */
export function toRequestCliError(cause: unknown, requestId: string | undefined): CliError {
  if (isMarketRequestSubmitBlocked(cause)) {
    return submitBlockedError(requestId ?? 'this', cause.extensions.blockers, {
      ...(cause.retryAfterSeconds === undefined
        ? {}
        : { retryAfterMs: cause.retryAfterSeconds * 1000 }),
      ...(cause.requestId === undefined ? {} : { requestId: cause.requestId }),
      cause,
    });
  }
  return toAccountResourceCliError(
    cause,
    requestId === undefined ? undefined : nextCommand(['requests', 'show', requestId])
  );
}

/** One line for a launch: what posts the market, in words. */
export function describeLaunch(launch: MarketRequestLaunch): string {
  const mode = LAUNCH_MODE_LABELS[launch.mode] ?? launch.mode;
  const poster = LAUNCH_POSTER_LABELS[launch.poster] ?? launch.poster;
  return `${mode}: ${poster}`;
}

const LAUNCH_MODE_LABELS: Readonly<Record<string, string>> = {
  kash_and_x: 'Kash + X',
  kash_only: 'Kash only',
  fixed: 'fixed',
};

const LAUNCH_POSTER_LABELS: Readonly<Record<string, string>> = {
  account: 'Kash posts it from your X account',
  creator: 'your X account is read-only, so you are asked to post it yourself',
  none: 'nothing is posted from your X account',
};

/**
 * Render a quote for a person deciding whether to pay. `launchChoice` is
 * the `--launch` the submit will send: the quote reports only what `auto`
 * would take, so an explicit choice is shown as chosen.
 */
export function renderQuote(
  quote: MarketRequestQuote,
  launchChoice: MarketRequestLaunchChoice | undefined
): void {
  const { sponsorship, affordability } = quote;
  print('');
  print(`  ${style.dim('Request      ')} ${quote.requestId}`);
  print(`  ${style.dim('Status       ')} ${colorStatus(quote.status)}`);
  print(`  ${style.dim('Seed         ')} ${formatUsdcAtomicExact(quote.seedAtomic)}`);
  print(`  ${style.dim('Minimum seed ')} ${formatUsdcAtomicExact(quote.minimumSeedAtomic)}`);
  // Null when the request cannot be submitted: nothing was priced for it.
  if (sponsorship === null) {
    print(
      `  ${style.dim('Price        ')} ${style.dim('none (this request cannot be submitted)')}`
    );
  } else {
    print(`  ${style.dim('Kash covers  ')} ${formatUsdcAtomicExact(sponsorship.sponsoredAtomic)}`);
    print(
      `  ${style.dim('You pay      ')} ${style.bold(formatUsdcAtomicExact(sponsorship.youPayAtomic))}`
    );
    print(`  ${style.dim('Cover reason ')} ${sponsorship.reason}`);
  }
  if (affordability !== null) {
    print(`  ${style.dim('Affordable   ')} ${describeAffordability(affordability.affordable)}`);
    if (affordability.balanceAtomic !== null) {
      print(
        `  ${style.dim('Balance      ')} ${formatUsdcAtomicExact(affordability.balanceAtomic)}`
      );
    }
    if (affordability.outstandingAtomic !== null) {
      print(
        `  ${style.dim('Already owed ')} ${formatUsdcAtomicExact(affordability.outstandingAtomic)}`
      );
    }
    if (affordability.shortfallAtomic !== null) {
      print(
        `  ${style.dim('Shortfall    ')} ${formatUsdcAtomicExact(affordability.shortfallAtomic)}`
      );
    }
  }
  print(`  ${style.dim('Launch       ')} ${describeQuotedLaunch(quote.launch, launchChoice)}`);
  print(
    `  ${style.dim('Submittable  ')} ${quote.submittable ? style.success('yes') : style.error('no')}`
  );
  print(`  ${style.dim('Quoted at    ')} ${formatDate(quote.quotedAt)}`);
  if (quote.blockers.length > 0) {
    print('');
    print(style.bold('Blockers'));
    for (const b of quote.blockers) {
      const wait = b.retryable ? style.dim(' (clears by waiting)') : '';
      const minimum =
        b.minimumAtomic === null ? '' : ` minimum ${formatUsdcAtomicExact(b.minimumAtomic)}`;
      print(`  - [${b.field}/${b.code}] ${b.message}${minimum}${wait}`);
      if (b.suggestion !== null) print(`    ${style.dim(b.suggestion)}`);
    }
  }
  print('');
}

function describeAffordability(affordable: boolean | null): string {
  // Null is a balance that could not be read just now, never "cannot afford".
  if (affordable === null)
    return style.warn('unknown (the balance could not be read; quote again shortly)');
  return affordable ? style.success('yes') : style.error('no');
}

function describeQuotedLaunch(
  launch: MarketRequestLaunch | null,
  choice: MarketRequestLaunchChoice | undefined
): string {
  if (choice !== undefined && choice !== 'auto') {
    return `${LAUNCH_MODE_LABELS[choice] ?? choice} (as you chose with --launch)`;
  }
  if (launch === null) return style.warn('unknown (your X account could not be read just now)');
  return describeLaunch(launch);
}

/** Render one request in full (`kash requests show`, the end of `watch`). */
export function renderRequest(request: MarketRequestResource): void {
  print('');
  print(`  ${style.dim('Request      ')} ${request.id}`);
  print(`  ${style.dim('Title        ')} ${request.title}`);
  print(`  ${style.dim('Status       ')} ${colorStatus(request.status)}`);
  if (request.parkReason !== null) {
    print(`  ${style.dim('Parked       ')} ${request.parkReason}`);
  }
  print(`  ${style.dim('Conversation ')} ${request.conversationId}`);
  print(`  ${style.dim('Generation   ')} ${String(request.generation)}`);
  print(`  ${style.dim('Seed         ')} ${formatUsdcAtomicExact(request.seedAtomic)}`);
  if (request.fee !== null) {
    print(`  ${style.dim('Fee payer    ')} ${request.fee.payer}`);
    print(`  ${style.dim('Kash covers  ')} ${formatUsdcAtomicExact(request.fee.sponsoredAtomic)}`);
    print(`  ${style.dim('You pay      ')} ${formatUsdcAtomicExact(request.fee.youPayAtomic)}`);
  }
  if (request.endDate !== null) {
    print(`  ${style.dim('Ends         ')} ${formatDate(request.endDate)}`);
  }
  if (request.outcomes.length > 0) {
    print(`  ${style.dim('Outcomes     ')} ${request.outcomes.map((o) => o.label).join(' | ')}`);
  }
  print(`  ${style.dim('Cover        ')} ${request.cover.ready ? 'ready' : 'not ready'}`);
  if (request.market !== null) {
    print(
      `  ${style.dim('Market       ')} ${request.market.id}${request.market.verified ? '' : style.dim(' (not yet verified)')}`
    );
  }
  if (request.failure !== null) {
    print(`  ${style.dim('Failure      ')} [${request.failure.code}] ${request.failure.reason}`);
  }
  if (request.review !== null) {
    print(`  ${style.dim('Review       ')} ${request.review.outcome}`);
    for (const reason of request.review.reasons) print(`    - ${reason}`);
    for (const amendment of request.review.amendments) {
      print(`    ${style.dim('change:')} ${amendment}`);
    }
  }
  print(`  ${style.dim('Updated      ')} ${formatDate(request.updatedAt)}`);
  print('');
}

/** The columns of `kash requests list`. */
export function requestRow(request: MarketRequestSummary): string[] {
  return [
    request.id,
    colorStatus(request.status),
    request.title,
    formatUsdcAtomicExact(request.seedAtomic),
    formatDate(request.updatedAt),
  ];
}
