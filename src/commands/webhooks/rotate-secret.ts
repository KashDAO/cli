/**
 * `kash webhooks rotate-secret` — rotate the signing secret for the
 * authenticating API key. The API returns the secret once: it is saved in a
 * private file made before the rotation is asked for (`secret-files.ts`),
 * and printed only with `--show-secret`.
 *
 * Deliveries are signed with the new and the old secret for 7 days, then
 * with the new one only, and the new one cannot be read again. Interactive callers (TTY, not --json, not
 * --quiet) get a confirmation prompt to prevent one-keystroke prod
 * webhook breakage. CI / scripted callers can bypass with `--yes`,
 * which is also what `--json --quiet` implies (no TTY for prompting,
 * caller knows what it's doing).
 */

import readline from 'node:readline/promises';

import { KashError } from '@kashdao/sdk';
import { Command } from 'commander';

import { causeMessage, CliError, CliValidationError, toCliError } from '../../errors.js';
import { configFileOf } from '../../utils/agent-account.js';
import { buildClient } from '../../utils/client.js';
import { setClosedPipeStatus } from '../../utils/closed-pipe.js';
import { formatDate } from '../../utils/formatting.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, print, printJsonWhole, style } from '../../utils/output.js';
import {
  assertShownValuesArePrinted,
  closedOutputNotice,
  printWebhookSecretFile,
  reserveWebhookSecretFile,
  rotateSecretWith,
} from '../../utils/secret-files.js';

import type { ReservedFile } from '../../utils/secure-write.js';
import type { RotatedWebhookSecret } from '@kashdao/sdk';

type RotateOptions = {
  yes?: boolean;
  out?: string;
  showSecret?: boolean;
};

export const rotateSecretCommand = new Command('rotate-secret')
  .description('Rotate the webhook signing secret for the current API key.')
  .option('-y, --yes', 'skip the interactive confirmation (required for --json --quiet)')
  .option(
    '-o, --out <path>',
    'save the secret in this new file (mode 0600; default: a new file beside the config file)'
  )
  .option('--show-secret', 'print the secret instead of saving it')
  .addHelpText(
    'after',
    `
Examples:
  $ kash webhooks rotate-secret                        # interactive confirm
  $ kash webhooks rotate-secret --yes                  # skip confirm
  $ kash webhooks rotate-secret --yes --json --quiet | jq -r .webhookSecretFile
  $ kash webhooks rotate-secret --yes --out ./new.webhook-secret

Notes:
  The new secret is saved in a private file, which the output names. An
  existing file is never overwritten.
  For 7 days every event is signed with both the new and the old secret.
  Give each receiver the new one in that time: after it, a receiver that
  still checks with the old one refuses every event.
  If the answer is lost the secret may have changed: run the command again.
  Only the last two secrets work, so give each receiver the newest at once.
`
  )
  .action(async (options: RotateOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    if (options.out !== undefined && options.showSecret === true) {
      throw new CliValidationError(
        '--out and --show-secret cannot be used together: each says where the new secret goes.',
        'Pass one of them, or neither to save it in a new file beside the config file.'
      );
    }
    assertShownValuesArePrinted(options, globals);

    const interactive = process.stdin.isTTY && !globals.quiet && !globals.json;
    const confirmed = options.yes === true || !interactive ? true : await confirm();
    if (!confirmed) {
      log.info('Aborted.');
      return;
    }

    let rotated: RotatedWebhookSecret;
    let file: ReservedFile | undefined;
    try {
      const { client, config } = await buildClient({ requireAuth: true, globals });
      if (options.showSecret !== true) {
        file = await reserveWebhookSecretFile({
          configFile: configFileOf(globals),
          profile: config.profile,
          out: options.out,
        });
      }
      rotated = await client.webhooks.rotateSecret();
    } catch (cause) {
      await file?.discard();
      throw rotationError(cause);
    }
    const { secret, ...times } = rotated;
    if (file !== undefined) await saveRotated(file, secret);
    setClosedPipeStatus(1, closedOutputNotice({ webhookSecret: { file: file?.path } }));

    if (globals.json) {
      printJsonWhole(file === undefined ? rotated : { ...times, webhookSecretFile: file.path });
      return;
    }

    if (file === undefined) {
      log.warn('Webhook secret rotated. The new secret is shown ONCE.');
      print('');
      print(`  ${style.bold('Secret')}: ${secret}`);
    } else {
      log.success('Webhook secret rotated and saved. Its value is not shown.');
      printWebhookSecretFile(file.path);
    }
    print(`  ${style.dim('Rotated at        ')}: ${formatDate(times.rotatedAt)}`);
    print(`  ${style.dim('Previous valid until')}: ${formatDate(times.previousRetainedUntil)}`);
    print('');
    log.info('Store this secret in your webhook receiver before the previous one ends.');
  });

/** Save the new secret; if that fails it is lost, and the one before it still works. */
async function saveRotated(file: ReservedFile, secret: string): Promise<void> {
  try {
    await file.save(`${secret}\n`);
  } catch (cause) {
    await file.discard();
    throw new CliError(
      `The webhook signing secret was rotated, but the new one could not be saved (${causeMessage(cause)}) and cannot be shown again.`,
      {
        code: 'CONFIGURATION',
        suggestion: `Your receiver keeps working with its current secret for now. Fix what is named above, or choose another file with --out, wait a minute and rotate again: ${rotateSecretWith()} That ends the current secret at once, so give your receiver the new one straight away.`,
        actionsOverride: [],
        cause,
      }
    );
  }
}

/**
 * A rotation whose answer was lost or unreadable may have been made. This
 * request takes no idempotency key: rotating again is the way on.
 */
function rotationError(cause: unknown): CliError {
  const mapped = toCliError(cause);
  if (!KashError.isKashError(cause) || !cause.outcomeUnknown) return mapped;
  return mapped.with({
    suggestion: `The secret may have changed, and the new one cannot be shown. Rotate again: ${rotateSecretWith()} Only the last two secrets work, so give your receiver the newest at once.`,
  });
}

async function confirm(): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(
      'Your current webhook secret stops working in 7 days, and Kash returns the new one only once. Continue? [y/N] '
    );
    return answer.trim().toLowerCase().startsWith('y');
  } finally {
    rl.close();
  }
}
