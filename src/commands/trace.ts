/**
 * `kash trace <correlationId>` — fetch the curated event timeline for
 * a single trade's correlation id.
 *
 * The correlation id is the identifier that ties together every event
 * a trade emits across the pipeline (intent parsing → funding →
 * bridge → execution → webhook delivery). Wraps the SDK's
 * `kash.traces.get(...)`. The server returns a sanitized timeline —
 * no raw event_data leaks — so this command is safe to share output
 * from.
 *
 * **Common workflow.** Get a trade's correlation id from
 * `kash trade status <id> --json | jq -r '.correlationId'`, then pass
 * it in here.
 */

import { Command } from 'commander';

import { CliValidationError, toCliError } from '../errors.js';
import { buildClient } from '../utils/client.js';
import { formatDate } from '../utils/formatting.js';
import { accountOption, actsForAccount, readGlobals } from '../utils/global-options.js';
import { nextCommand } from '../utils/next-command.js';
import { print, printJson, style } from '../utils/output.js';
import { isUuid } from '../utils/uuid.js';

import type { TraceEvent, TraceResource } from '@kashdao/sdk';

export const traceCommand = actsForAccount(new Command('trace'))
  .description("Fetch the curated event timeline for a trade's correlation id.")
  .argument(
    '<correlationId>',
    'correlation UUID — see `kash trade status <id> --json | jq -r .correlationId`'
  )
  .addHelpText(
    'after',
    `
Examples:
  $ kash trace 33333333-3333-3333-3333-333333333333
  $ kash trace 33333333-... --json --quiet | jq '.events[] | {type, occurredAt}'

Notes:
  - Trace returns 404 (CONFLICT-style) if the correlation id is unknown OR your
    API key does not own the trade behind it. This is by design — it prevents
    enumeration of other users' correlation ids.
  - Output is curated: raw event_data is NOT returned. Only allowlisted fields
    (txHash, tokensOut, errorCode, etc.) appear.
`
  )
  .action(async (correlationId: string, _opts, cmd: Command) => {
    const globals = readGlobals(cmd);

    if (!isUuid(correlationId)) {
      throw new CliValidationError(
        '<correlationId> must be a UUID.',
        `It is \`correlationId\` in the answer of \`${nextCommand('trade status <id> --json')}\`.`,
        'correlationId'
      );
    }

    let trace: TraceResource;
    try {
      const { client } = await buildClient({ requireAuth: true, globals });
      trace = await client.traces.get(correlationId, accountOption(globals));
    } catch (cause) {
      throw toCliError(cause);
    }

    if (globals.json) {
      printJson(trace);
      return;
    }
    renderHuman(trace);
  });

/**
 * Human-mode timeline. Each event is one line:
 *   `[timestamp] event.type    summary`
 * with summary derived from the curated `data` fields.
 */
function renderHuman(trace: TraceResource): void {
  print('');
  print(`  ${style.dim('Correlation ')} ${trace.correlationId}`);
  print(`  ${style.dim('Events      ')} ${String(trace.events.length)}`);
  print('');
  if (trace.retention?.expired === true) {
    print(
      style.dim(
        `  (the trade is older than the ${String(trace.retention.windowDays)}-day event ` +
          'retention window: events past it have been deleted, so this timeline may be ' +
          `incomplete. \`${nextCommand('trade status <id>')}\` still shows the trade.)`
      )
    );
    print('');
  }
  if (trace.events.length === 0) {
    if (trace.retention?.expired !== true) {
      print(style.dim('  (no events emitted yet — has the trade started?)'));
    }
    return;
  }
  for (const event of trace.events) {
    print(
      `  ${style.dim(formatDate(event.occurredAt))}  ${formatType(event.type)}  ${formatSummary(event)}`
    );
  }
}

/**
 * Strip the `com.kash.` prefix and `.v1` suffix so the type column
 * stays readable: `com.kash.trade.executed.v1` → `trade.executed`.
 */
function formatType(type: string): string {
  return style.bold(type.replace(/^com\.kash\./, '').replace(/\.v\d+$/, ''));
}

/**
 * One-line summary of the curated `data` bag. Picks the fields that
 * matter per event flavour without printing the full record.
 */
function formatSummary(event: TraceEvent): string {
  const d = event.data;
  const parts: string[] = [];
  if (d.tradeId) parts.push(`trade=${d.tradeId.slice(0, 8)}`);
  if (d.side) parts.push(`side=${d.side}`);
  if (d.outcomeIndex !== undefined) parts.push(`outcome=${String(d.outcomeIndex)}`);
  if (d.amount) parts.push(`amount=${d.amount}`);
  if (d.txHash) parts.push(`tx=${d.txHash.slice(0, 10)}…`);
  if (d.tokensOut) parts.push(`tokensOut=${d.tokensOut}`);
  if (d.errorCode) parts.push(style.error(`error=${d.errorCode}`));
  if (d.errorMessage) parts.push(style.error(`"${d.errorMessage}"`));
  if (d.reason) parts.push(`reason="${d.reason}"`);
  if (d.chainId !== undefined) parts.push(`chain=${String(d.chainId)}`);
  return parts.length === 0 ? style.dim('(no curated fields)') : parts.join(' ');
}
