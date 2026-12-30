/**
 * `kash recover`: revoke every active key of the agent account and store a
 * new one, for a lost or leaked key.
 *
 * Acts with the account secret the profile holds. Recovering revokes every
 * active key, the profile's included, so it asks first: without a terminal,
 * or with `--json` / `--quiet`, it needs `--yes` and sends nothing otherwise.
 * The new key is stored in the profile and never printed, so it never
 * reaches a terminal scrollback or a log; a webhook signing secret made with
 * it is saved in a private file (`secret-files.ts`). The
 * recovery's `Idempotency-Key` is stored before it is sent, so a run that
 * crashed before storing the key resumes the same recovery.
 */

import readline from 'node:readline/promises';

import { Command } from 'commander';

import { CliValidationError } from '../errors.js';
import {
  checkName,
  configFileOf,
  finishKeyRequest,
  loadAgentAccount,
  parseScopes,
  parseWebhookUrl,
  printWebhookSecret,
  profileWriteOptions,
  recoverAgentAccount,
  toAgentAccountCliError,
} from '../utils/agent-account.js';
import { setClosedPipeStatus } from '../utils/closed-pipe.js';
import { readGlobals } from '../utils/global-options.js';
import { log, print, printJsonWhole, style } from '../utils/output.js';
import {
  assertShownValuesArePrinted,
  closedOutputNotice,
  printWebhookSecretFile,
  reserveWebhookSecretFile,
  saveIssuedWebhookSecret,
} from '../utils/secret-files.js';

import type { RecoveredAccountKey } from '@kashdao/sdk/accounts';

type RecoverOptions = {
  name?: string;
  scopes?: string;
  webhookUrl?: string;
  yes?: boolean;
  showSecret?: boolean;
};

export const recoverCommand = new Command('recover')
  .description(
    'Revoke every active key of the agent account and store a new one (with the account secret).'
  )
  .requiredOption('--name <name>', 'a label for the new key, 1 to 80 characters')
  .option('--scopes <a,b>', 'scopes of the new key, comma-separated (default: the agent scopes)')
  .option(
    '--webhook-url <url>',
    "deliver the new key's webhooks to this HTTPS URL (its signing secret is saved in a private file)"
  )
  .option('--show-secret', 'print the signing secret instead of saving it')
  .option(
    '-y, --yes',
    'recover without asking (required without a terminal, and with --json or --quiet)'
  )
  .addHelpText(
    'after',
    `
Every active key of the account stops authenticating within 60 seconds,
including keys you handed to other programs. The new key replaces the
profile's key.

Examples:
  $ kash recover --name "recovered"
  $ kash recover --name "recovered" --yes --json --quiet
`
  )
  .action(async (options: RecoverOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const name = checkName(options.name ?? '', 'name');
    const scopes = parseScopes(options.scopes);
    const webhookUrl = parseWebhookUrl(options.webhookUrl);
    assertShownValuesArePrinted(options, globals);
    const confirmed = options.yes === true;
    const interactive = process.stdin.isTTY === true && !globals.json && !globals.quiet;
    if (!confirmed && !interactive) {
      throw new CliValidationError(
        'Recovering revokes every active key of the account, and this run cannot ask you to confirm (no terminal, or --json/--quiet).',
        'Re-run with --yes.',
        'yes'
      );
    }
    const account = await loadAgentAccount(globals).catch((cause: unknown) => {
      throw toAgentAccountCliError(cause, {});
    });
    if (!confirmed && !(await confirmRecovery())) {
      log.info('Aborted. No key was revoked.');
      return;
    }

    // The secret comes back once: make sure of its file before anything is revoked.
    const secretFile =
      webhookUrl === undefined || options.showSecret === true
        ? undefined
        : await reserveWebhookSecretFile({
            configFile: configFileOf(globals),
            profile: account.config.profile,
            keyName: name,
          });

    let key: RecoveredAccountKey;
    try {
      const writeOptions = profileWriteOptions(account.config, globals);
      const recovered = await recoverAgentAccount(
        account,
        { name, scopes, webhookUrl },
        { writeOptions }
      );
      key = recovered.key;
      await finishKeyRequest(recovered, writeOptions, { profile: { apiKey: key.key } });
    } catch (cause) {
      await secretFile?.discard();
      throw toAgentAccountCliError(cause, { signupId: account.signupId });
    }

    const keptIn = { profile: account.config.profile };
    const webhookSecretFile =
      secretFile === undefined ? undefined : await saveIssuedWebhookSecret(secretFile, key, keptIn);
    const webhookSecret = secretFile === undefined ? key.webhookSecret : undefined;
    setClosedPipeStatus(
      1,
      closedOutputNotice({
        key: { id: key.id, keptIn },
        webhookSecret: key.webhookSecret === undefined ? undefined : { file: webhookSecretFile },
      })
    );

    if (globals.json) {
      printJsonWhole({
        signupId: account.signupId,
        profile: account.config.profile,
        configFile: configFileOf(globals),
        key: { id: key.id, prefix: key.prefix, scopes: key.scopes },
        revokedCount: key.revokedCount,
        ...(webhookSecret === undefined ? {} : { webhookSecret }),
        ...(webhookSecretFile === undefined ? {} : { webhookSecretFile }),
      });
      return;
    }
    log.success(
      `Recovered: ${String(key.revokedCount)} key${key.revokedCount === 1 ? '' : 's'} revoked, a new one stored.`
    );
    print(`  ${style.dim('Profile')} ${account.config.profile}`);
    print(`  ${style.dim('API key')} ${key.prefix}… (stored in the profile)`);
    print(`  ${style.dim('Scopes ')} ${key.scopes.join(', ')}`);
    printWebhookSecretFile(webhookSecretFile);
    printWebhookSecret(webhookSecret, 'profile');
  });

async function confirmRecovery(): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(
      'Revoke every active key of this account and issue a new one? [y/N] '
    );
    return answer.trim().toLowerCase().startsWith('y');
  } finally {
    rl.close();
  }
}
