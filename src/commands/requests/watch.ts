/**
 * `kash requests watch <requestId>` — poll a market request until it
 * reaches a status you name (default: `live`, `failed`, `rejected`,
 * `withdrawn` or `changes_requested`, every status that ends the request
 * or needs you). Ctrl-C aborts the in-flight poll cleanly.
 *
 * A status the CLI does not know never ends the default wait (it is
 * treated as in progress) and is shown as the API sent it.
 */

import { MarketRequestStatusSchema } from '@kashdao/sdk/market-requests';
import { Command } from 'commander';
import ora from 'ora';

import { CliValidationError } from '../../errors.js';
import { buildClient } from '../../utils/client.js';
import { shortId } from '../../utils/formatting.js';
import {
  accountOption,
  actsForAccount,
  parsePositiveInt,
  readGlobals,
} from '../../utils/global-options.js';
import { isQuiet, printJson } from '../../utils/output.js';

import { renderRequest, toRequestCliError } from './shared.js';

import type { MarketRequestResource } from '@kashdao/sdk/market-requests';

type WatchOptions = {
  until?: string;
  timeout?: string;
  pollInterval?: string;
};

const KNOWN_STATUSES: readonly string[] = MarketRequestStatusSchema.options;

export const watchRequestCommand = actsForAccount(new Command('watch'))
  .description(
    'Wait until a market request reaches a status (default: live or one that needs you).'
  )
  .argument('<requestId>', 'market request UUID')
  .option(
    '--until <statuses>',
    `comma-separated statuses to stop on (${KNOWN_STATUSES.join(', ')})`
  )
  .option('--timeout <s>', 'give up after this many seconds (default 600)')
  .option('--poll-interval <s>', 'seconds between reads (default 10, minimum 1)')
  .addHelpText(
    'after',
    `
Review can take longer than the default timeout: on TIMEOUT the request is
where it was; watch it again or read it later with \`kash requests show\`.

Examples:
  $ kash requests watch 7c1d...
  $ kash requests watch 7c1d... --until live,failed --timeout 3600
  $ kash requests watch 7c1d... --json --quiet | jq -r '.market.id'
`
  )
  .action(async (requestId: string, options: WatchOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const until = parseUntil(options.until);
    const timeoutMs =
      options.timeout === undefined ? 600_000 : parsePositiveInt(options.timeout, 'timeout') * 1000;
    const pollIntervalMs =
      options.pollInterval === undefined
        ? 10_000
        : parsePositiveInt(options.pollInterval, 'poll-interval') * 1000;

    // Ctrl-C / SIGTERM abort the in-flight poll, as `kash trade status --poll`.
    const ac = new AbortController();
    const onSig = (): void => ac.abort();
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    const spinner =
      globals.json || isQuiet()
        ? undefined
        : ora({
            text: `Watching market request ${shortId(requestId)}…`,
            stream: process.stderr,
          }).start();

    let request: MarketRequestResource;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      request = await client.marketRequests.waitForStatus(requestId, {
        timeoutMs,
        pollIntervalMs,
        signal: ac.signal,
        ...accountOption(globals),
        ...(until === undefined ? {} : { until: (status: string) => until.has(status) }),
        ...(spinner === undefined
          ? {}
          : {
              onStatus: (current: MarketRequestResource) => {
                spinner.text = `Market request ${shortId(current.id)}: ${current.status}`;
              },
            }),
      });
      spinner?.succeed(`Market request ${shortId(request.id)}: ${request.status}`);
    } catch (cause) {
      spinner?.fail('Watching stopped.');
      throw toRequestCliError(cause, requestId);
    } finally {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }

    if (globals.json) {
      printJson(request);
      return;
    }
    renderRequest(request);
  });

/**
 * Parse `--until`. Only statuses this CLI knows are accepted: a typo
 * (`--until lve`) would otherwise wait out the whole timeout for a status
 * that never comes.
 */
function parseUntil(raw: string | undefined): ReadonlySet<string> | undefined {
  if (raw === undefined) return undefined;
  const statuses = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (statuses.length === 0) {
    throw new CliValidationError(
      '--until needs at least one status.',
      `Pass a comma-separated list of ${KNOWN_STATUSES.join(', ')}.`,
      'until'
    );
  }
  const unknown = statuses.filter((s) => !KNOWN_STATUSES.includes(s));
  if (unknown.length > 0) {
    throw new CliValidationError(
      `--until names an unknown status: ${unknown.join(', ')}.`,
      `Known statuses: ${KNOWN_STATUSES.join(', ')}.`,
      'until'
    );
  }
  return new Set(statuses);
}
