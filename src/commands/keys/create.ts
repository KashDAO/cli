/**
 * `kash keys create`: issue an API key with the account secret.
 *
 * The key is printed once, for handing to another program, and never again:
 * the server keeps only its hash. With `--store` it replaces the profile's
 * key instead and only its prefix is printed. The issue's `Idempotency-Key`
 * is stored first, so a crashed run resumes it; a replayed issue is revoked
 * and issued once more, because a replay carries no key to hand over.
 */

import { Command } from 'commander';

import {
  checkName,
  finishKeyRequest,
  issueAgentKey,
  keyWaitSpinner,
  loadAgentAccount,
  parseScopes,
  parseWebhookUrl,
  printWebhookSecret,
  profileWriteOptions,
  toAgentAccountCliError,
} from '../../utils/agent-account.js';
import { setClosedPipeStatus } from '../../utils/closed-pipe.js';
import { readGlobals } from '../../utils/global-options.js';
import { log, print, printJson, style } from '../../utils/output.js';

import type { IssuedAccountKey } from '@kashdao/sdk/accounts';

type CreateOptions = {
  name?: string;
  scopes?: string;
  webhookUrl?: string;
  store?: boolean;
};

export const createKeyCommand = new Command('create')
  .description('Issue an API key with the account secret (agent accounts; shown once).')
  .requiredOption('--name <name>', 'a label for the key, 1 to 80 characters')
  .option(
    '--scopes <a,b>',
    'scopes, comma-separated (default: the agent scopes; withdrawals:write only when named)'
  )
  .option(
    '--webhook-url <url>',
    "deliver the key's webhooks to this HTTPS URL (its signing secret is printed once)"
  )
  .option('--store', "replace the profile's API key with the new key and print only its prefix")
  .addHelpText(
    'after',
    `
Needs the account secret that kash signup stored in the profile. Keys for a
person's account are made in the webapp.

Examples:
  $ kash keys create --name "backtester" --scopes markets:read,markets:quote
  $ kash keys create --name "rotated" --store
  $ kash keys create --name "worker" --json --quiet | jq -r .key
  $ kash keys create --name "payer" --scopes portfolio:read,withdrawals:write \
      --webhook-url https://agent.example.com/kash-hooks

A key with withdrawals:write can move the account's USDC out, up to its
daily limit: keep it as close as the account secret.
`
  )
  .action(async (options: CreateOptions, cmd: Command) => {
    const globals = readGlobals(cmd);
    const name = checkName(options.name ?? '', 'name');
    const scopes = parseScopes(options.scopes);
    const webhookUrl = parseWebhookUrl(options.webhookUrl);
    const account = await loadAgentAccount(globals).catch((cause: unknown) => {
      throw toAgentAccountCliError(cause, {});
    });
    const store = options.store === true;

    let key: IssuedAccountKey;
    const spinner = keyWaitSpinner(globals.json);
    try {
      const writeOptions = profileWriteOptions(account.config, globals);
      const issued = await issueAgentKey(
        account,
        { name, scopes, webhookUrl },
        { writeOptions, onWait: spinner.onWait }
      );
      key = issued.key;
      // Clear the pending request with the key's store: a crash between the
      // two resumes the request and revokes the key it issued.
      await finishKeyRequest(issued, writeOptions, store ? { profile: { apiKey: key.key } } : {});
    } catch (cause) {
      throw toAgentAccountCliError(cause, { signupId: account.signupId });
    } finally {
      spinner.stop();
    }

    // From here the key is live. If nobody reads the output, say what was lost.
    setClosedPipeStatus(
      1,
      store
        ? `The output was closed. Key ${key.id} is stored in the profile; if you asked for a webhook, make a new signing secret with: kash webhooks rotate-secret`
        : `The output was closed before key ${key.id} was read, and it cannot be shown again. Revoke it: kash keys revoke ${key.id}`
    );
    const shown = {
      id: key.id,
      prefix: key.prefix,
      name: key.name,
      scopes: key.scopes,
      tier: key.tier,
      createdAt: key.createdAt,
      ...(key.webhookSecret === undefined ? {} : { webhookSecret: key.webhookSecret }),
    };
    if (globals.json) {
      printJson(store ? { ...shown, stored: true } : { ...shown, key: key.key, stored: false });
      return;
    }
    if (store) {
      log.success(`API key ${key.prefix}… is now the key of profile "${account.config.profile}".`);
    } else {
      log.success(`API key ${key.id} issued. It is shown once: store it now.`);
      print(key.key);
    }
    print(`  ${style.dim('Name  ')} ${key.name}`);
    print(`  ${style.dim('Scopes')} ${key.scopes.join(', ')}`);
    printWebhookSecret(key.webhookSecret);
  });
