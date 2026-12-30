/**
 * `kash keys create`: issue an API key with the account secret.
 *
 * The API returns the key once and keeps only its hash. By default the
 * command saves it in a private file, created before the key is asked for,
 * and prints the file's path (`secret-files.ts`). `--show-key` prints the
 * key instead, and `--store` makes it the profile's key. The issue's
 * `Idempotency-Key`
 * is stored first, so a crashed run resumes it; a replayed issue is revoked
 * and issued once more, because a replay carries no key to hand over.
 */

import { Command } from 'commander';

import { CliError, CliValidationError } from '../../errors.js';
import {
  checkName,
  configFileOf,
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
import { log, print, printJsonWhole, style } from '../../utils/output.js';
import {
  assertShownValuesArePrinted,
  closedOutputNotice,
  keyKeptIn,
  keyNotKeptError,
  printKeyFile,
  printWebhookSecretFile,
  reserveKeyFile,
  reserveWebhookSecretFile,
  saveIssuedWebhookSecret,
  type KeyKeptIn,
} from '../../utils/secret-files.js';

import type { ReservedFile } from '../../utils/secure-write.js';
import type { IssuedAccountKey } from '@kashdao/sdk/accounts';

type CreateOptions = {
  name?: string;
  scopes?: string;
  webhookUrl?: string;
  out?: string;
  store?: boolean;
  showKey?: boolean;
  showSecret?: boolean;
};

export const createKeyCommand = new Command('create')
  .description(
    'Issue an API key with the account secret and save it in a private file (agent accounts).'
  )
  .requiredOption('--name <name>', 'a label for the key, 1 to 80 characters')
  .option(
    '--scopes <a,b>',
    'scopes, comma-separated (default: the agent scopes; withdrawals:write only when named)'
  )
  .option(
    '--webhook-url <url>',
    "deliver the key's webhooks to this HTTPS URL (its signing secret is saved in a private file)"
  )
  .option(
    '-o, --out <path>',
    'save the key in this new file (mode 0600; default: a new file beside the config file)'
  )
  .option(
    '--show-key',
    'print the key and its signing secret instead of saving them: whatever reads the output holds them'
  )
  .option('--show-secret', 'print the signing secret of --webhook-url instead of saving it')
  .option('--store', "replace the profile's API key with the new key and print only its prefix")
  .addHelpText(
    'after',
    `
Needs the account secret that kash signup stored in the profile. Keys for a
person's account are made in the webapp.

The API returns a key once. It is saved in a private file of its own, which
the output names; the key is not printed. An existing file is never
overwritten. With --webhook-url the signing secret is saved in a file of its
own too, with or without --store.

Examples:
  $ kash keys create --name "backtester" --scopes markets:read,markets:quote
  $ kash keys create --name "worker" --json --quiet | jq -r .keyFile
  $ kash keys create --name "worker" --out ./worker.key
  $ kash keys create --name "rotated" --store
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
    assertOneDestination(options);
    assertShownValuesArePrinted(options, globals);
    const account = await loadAgentAccount(globals).catch((cause: unknown) => {
      throw toAgentAccountCliError(cause, {});
    });
    const store = options.store === true;
    const showKey = options.showKey === true;

    // Each value comes back once: make sure of its file before asking for it.
    const where = {
      configFile: configFileOf(globals),
      profile: account.config.profile,
      keyName: name,
    };
    const keyFile =
      store || showKey ? undefined : await reserveKeyFile({ ...where, out: options.out });
    let secretFile: ReservedFile | undefined;
    if (webhookUrl !== undefined && !showKey && options.showSecret !== true) {
      try {
        secretFile = await reserveWebhookSecretFile({ ...where, beside: keyFile });
      } catch (cause) {
        await keyFile?.discard();
        throw cause;
      }
    }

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
      // Save the key before the pending request is cleared, or clear it with
      // the key's store: a crash between the two resumes the request and
      // revokes the key it issued.
      const finish = async (): Promise<void> => {
        await finishKeyRequest(issued, writeOptions, store ? { profile: { apiKey: key.key } } : {});
      };
      if (keyFile === undefined) await finish();
      else await saveKeyThen(keyFile, key, finish);
    } catch (cause) {
      await keyFile?.discard();
      await secretFile?.discard();
      throw toAgentAccountCliError(cause, { signupId: account.signupId });
    } finally {
      spinner.stop();
    }

    // A secret is saved in a file only when the key was kept too (`--show-key` prints both).
    const keptIn: KeyKeptIn | undefined =
      keyFile !== undefined
        ? { file: keyFile.path }
        : store
          ? { profile: account.config.profile }
          : undefined;
    const webhookSecretFile =
      secretFile === undefined || keptIn === undefined
        ? undefined
        : await saveIssuedWebhookSecret(secretFile, key, keptIn);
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
        id: key.id,
        prefix: key.prefix,
        name: key.name,
        scopes: key.scopes,
        tier: key.tier,
        createdAt: key.createdAt,
        ...(webhookSecret === undefined ? {} : { webhookSecret }),
        ...(showKey ? { key: key.key } : {}),
        stored: store,
        ...(keyFile === undefined ? {} : { keyFile: keyFile.path }),
        ...(webhookSecretFile === undefined ? {} : { webhookSecretFile }),
      });
      return;
    }
    if (store) {
      log.success(`API key ${key.prefix}… is now the key of profile "${account.config.profile}".`);
    } else if (keyFile !== undefined) {
      log.success(`API key ${key.id} issued and saved. Its value is not shown.`);
    } else {
      log.success(`API key ${key.id} issued. It is shown once: store it now.`);
      print(key.key);
    }
    print(`  ${style.dim('Name  ')} ${key.name}`);
    if (keyFile !== undefined) print(`  ${style.dim('Prefix')} ${key.prefix}…`);
    print(`  ${style.dim('Scopes')} ${key.scopes.join(', ')}`);
    if (keyFile !== undefined) printKeyFile(keyFile.path);
    printWebhookSecretFile(webhookSecretFile);
    printWebhookSecret(
      webhookSecret,
      keptIn === undefined ? { printedKeyId: key.id } : keyKeptIn(keptIn)
    );
  });

/** `--out`, `--show-key` and `--store` each say where the key goes: at most one of them. */
function assertOneDestination(options: CreateOptions): void {
  const chosen = [
    ...(options.out === undefined ? [] : ['--out']),
    ...(options.showKey === true ? ['--show-key'] : []),
    ...(options.store === true ? ['--store'] : []),
  ];
  if (chosen.length > 1) {
    throw new CliValidationError(
      `${chosen.join(' and ')} cannot be used together: each says where the new key goes.`,
      'Pass one of them, or none to save the key in a new file beside the config file.'
    );
  }
}

/**
 * Save the key and then record in the profile that its request is done. When
 * either fails, name the key: it is active, and its value is about to be
 * gone. A CONFLICT already names it (`keyNotConfirmedError`).
 */
async function saveKeyThen(
  file: ReservedFile,
  key: IssuedAccountKey,
  finish: () => Promise<void>
): Promise<void> {
  try {
    await file.save(`${key.key}\n`);
    await finish();
  } catch (cause) {
    if (cause instanceof CliError && cause.code === 'CONFLICT') throw cause;
    throw keyNotKeptError(key.id, cause);
  }
}
