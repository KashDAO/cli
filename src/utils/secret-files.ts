/**
 * The private files a new API key and a new webhook signing secret are saved
 * in, so that neither is printed: a terminal scrollback, a log or an AI
 * agent's chat would keep it.
 *
 *   <config file>.keys/<profile>-<key name>.key             a new key
 *   <key file>.webhook-secret                               the signing secret made with it
 *   <config file>.keys/<profile>-<key name>.webhook-secret  the same, for a key kept elsewhere
 *   <config file>.keys/<profile>.webhook-secret             a rotated signing secret
 *
 * `--out` names the file instead. The API returns each value once, so its
 * file is created before the request ({@link reserveOwnerOnlyFile}): a folder
 * that cannot be written, or a name already taken, is found while there is
 * still nothing to lose. A file holds one value and a newline, for
 * `--key-from file:FILE` and `kash webhooks verify --secret-file FILE`.
 */

import { basename, dirname, join, resolve } from 'node:path';

import { causeMessage, CliConfigurationError, CliError, CliValidationError } from '../errors.js';

import { ensureOwnerOnlyDir } from './file-lock.js';
import { nextCommand, sameKeyNote, type CommandKey } from './next-command.js';
import { log, printAlways, style } from './output.js';
import { errorCode } from './physical-path.js';
import { reserveOwnerOnlyFile, type ReservedFile } from './secure-write.js';

import type { GlobalOptions } from './global-options.js';

/** How many files one name may take before the command asks for `--out`. */
const MAX_NAMES = 1_000;

const WEBHOOK_SECRET_SUFFIX = '.webhook-secret';

/** Create the file a new key will be saved in: `out`, or the first free default name. */
export async function reserveKeyFile(options: {
  readonly configFile: string;
  readonly profile: string;
  readonly keyName: string;
  readonly out: string | undefined;
}): Promise<ReservedFile> {
  if (options.out !== undefined) return await reserveNamed(options.out);
  const dir = await secretsDir(options.configFile);
  return await reserveFree(dir, keyStem(options.profile, options.keyName), '.key');
}

/** Create the file a new webhook signing secret will be saved in. */
export async function reserveWebhookSecretFile(options: {
  readonly configFile: string;
  readonly profile: string;
  /** The key made in the same request; `undefined` for a rotation. */
  readonly keyName?: string;
  /** The file the key itself is saved in: the secret goes beside it. */
  readonly beside?: ReservedFile | undefined;
  readonly out?: string | undefined;
}): Promise<ReservedFile> {
  if (options.out !== undefined) return await reserveNamed(options.out);
  if (options.beside !== undefined) {
    const { path } = options.beside;
    return await reserveFree(dirname(path), basename(path), WEBHOOK_SECRET_SUFFIX);
  }
  const { profile, keyName } = options;
  const dir = await secretsDir(options.configFile);
  const stem = keyName === undefined ? profile : keyStem(profile, keyName);
  return await reserveFree(dir, stem, WEBHOOK_SECRET_SUFFIX);
}

/**
 * Save the signing secret that came with a key, and return its path;
 * `undefined` when the key has none. `keptIn` says where the key is, for the
 * error of a save that fails: the key works, and only its secret is lost.
 */
export async function saveIssuedWebhookSecret(
  file: ReservedFile,
  key: { readonly id: string; readonly webhookSecret?: string | undefined },
  keptIn: KeyKeptIn
): Promise<string | undefined> {
  if (key.webhookSecret === undefined) {
    await file.discard();
    return undefined;
  }
  try {
    await file.save(`${key.webhookSecret}\n`);
    return file.path;
  } catch (cause) {
    await file.discard();
    throw new CliError(
      `Key ${key.id} is active and ${describeKept(keptIn)}, but its webhook signing secret could not be saved (${causeMessage(cause)}) and cannot be shown again.`,
      {
        code: 'CONFIGURATION',
        suggestion: `Do not make another key. Make a new signing secret with that key: ${rotateSecretWith(keyKeptIn(keptIn))}`,
        actionsOverride: [],
        cause,
      }
    );
  }
}

/** Where a new key was kept: a file of its own, or the profile. */
export type KeyKeptIn = { readonly file: string } | { readonly profile: string };

function describeKept(keptIn: KeyKeptIn): string {
  return 'file' in keptIn ? `saved in ${keptIn.file}` : `stored in the profile "${keptIn.profile}"`;
}

/** The key a command must run with to act as the one kept there. */
export function keyKeptIn(keptIn: KeyKeptIn): CommandKey {
  return 'file' in keptIn ? keptIn : 'profile';
}

/** The sentence end that says how to make a new signing secret for `key`; for this run's own key when omitted. */
export function rotateSecretWith(key?: CommandKey): string {
  const command = nextCommand('webhooks rotate-secret', key === undefined ? {} : { key });
  return `\`${command}\`.${sameKeyNote(command)}`;
}

/**
 * What to say on stderr when the output was closed: every value the command
 * made, where each is, and what to do about one that was only printed.
 */
export function closedOutputNotice(made: {
  /** A new key; `undefined` `keptIn` when it was only printed. */
  readonly key?: { readonly id: string; readonly keptIn: KeyKeptIn | undefined };
  /** A new signing secret; `undefined` `file` when it was only printed. */
  readonly webhookSecret?: { readonly file: string | undefined } | undefined;
}): string {
  const { key, webhookSecret } = made;
  const parts = ['The output was closed.'];
  if (key?.keptIn !== undefined) parts.push(`Key ${key.id} is ${describeKept(key.keptIn)}.`);
  if (webhookSecret?.file !== undefined) {
    parts.push(`The new webhook signing secret is saved in ${webhookSecret.file}.`);
  }
  if (key !== undefined && key.keptIn === undefined) {
    parts.push(
      `Key ${key.id} was only printed and cannot be shown again. If you did not read it, revoke it and make another: ${nextCommand(['keys', 'revoke', key.id])}`
    );
  } else if (webhookSecret !== undefined && webhookSecret.file === undefined) {
    const again = rotateSecretWith(key?.keptIn === undefined ? undefined : keyKeptIn(key.keptIn));
    parts.push(
      `The new webhook signing secret was only printed and cannot be shown again. If you did not read it, make another: ${again}`
    );
  }
  return parts.join(' ');
}

/**
 * Refuse a flag that prints a value under `--quiet` without `--json`, which
 * prints nothing: the value comes back once and would be lost. Call it
 * before anything is sent.
 */
export function assertShownValuesArePrinted(
  options: { readonly showKey?: boolean; readonly showSecret?: boolean },
  globals: Pick<GlobalOptions, 'json' | 'quiet'>
): void {
  if (!globals.quiet || globals.json) return;
  const flag =
    options.showKey === true ? 'show-key' : options.showSecret === true ? 'show-secret' : undefined;
  if (flag === undefined) return;
  throw new CliValidationError(
    `--quiet hides what --${flag} prints, and the value cannot be shown again. Nothing was sent to Kash.`,
    `Add --json to print it, or drop --${flag} to save it in a private file.`,
    flag
  );
}

/** Name the file a new key was saved in, in human output, `--quiet` included. */
export function printKeyFile(path: string): void {
  printAlways(`  ${style.dim('File  ')} ${path} (mode 0600)`);
}

/** Name the file of a saved signing secret, in human output, `--quiet` included. */
export function printWebhookSecretFile(path: string | undefined): void {
  if (path === undefined) return;
  printAlways(`  ${style.dim('Webhook secret file')} ${path} (mode 0600)`);
  log.info('Give your webhook receiver the signing secret in that file.');
}

/**
 * The error of a key that was issued and could not be kept. It is active and
 * nobody holds it, so its id (not a credential) and the way to revoke it are
 * in the message.
 */
export function keyNotKeptError(keyId: string, cause: unknown): CliError {
  return new CliError(
    `Key ${keyId} was issued but could not be saved (${causeMessage(cause)}). The key is active, nobody holds it, and it cannot be shown again.`,
    {
      code: 'CONFIGURATION',
      suggestion: `Revoke it: \`${nextCommand(['keys', 'revoke', keyId])}\`. Then make another: fix what is named above, or choose another file with --out, and re-run this command with the same --name, --scopes and --webhook-url.`,
      actionsOverride: [],
      cause,
    }
  );
}

/** The folder of the default files, beside the config file. No command deletes it. */
export function secretsDirOf(configFile: string): string {
  const file = resolve(configFile);
  return join(dirname(file), `${basename(file)}.keys`);
}

/** Create that folder at `0700`. */
async function secretsDir(configFile: string): Promise<string> {
  const dir = secretsDirOf(configFile);
  try {
    await ensureOwnerOnlyDir(dir);
  } catch (cause) {
    throw notWritable(dir, cause);
  }
  return dir;
}

async function reserveNamed(out: string): Promise<ReservedFile> {
  const path = resolve(out);
  const reserved = await reserveOne(path);
  if (reserved !== undefined) return reserved;
  throw new CliValidationError(
    `${path} already exists. It was not overwritten, and nothing was sent to Kash.`,
    'Pass another --out. If an interrupted run left the file empty, delete it and re-run.',
    'out'
  );
}

/**
 * Create `<stem><suffix>` in `dir`, or the first free of `<stem>-2<suffix>`
 * and so on. The file name is whole before it is joined to `dir`, so no stem
 * can name another folder.
 */
async function reserveFree(dir: string, stem: string, suffix: string): Promise<ReservedFile> {
  for (let n = 1; n <= MAX_NAMES; n += 1) {
    const name = n === 1 ? `${stem}${suffix}` : `${stem}-${String(n)}${suffix}`;
    const reserved = await reserveOne(join(dir, name));
    if (reserved !== undefined) return reserved;
  }
  throw new CliConfigurationError(
    `${dir} already holds ${String(MAX_NAMES)} files of this name. Nothing was sent to Kash.`,
    'Delete the files you no longer need, or name another with --out.'
  );
}

async function reserveOne(path: string): Promise<ReservedFile | undefined> {
  try {
    return await reserveOwnerOnlyFile(path);
  } catch (cause) {
    if (errorCode(cause) === 'EEXIST') return undefined;
    throw notWritable(path, cause);
  }
}

function notWritable(path: string, cause: unknown): CliConfigurationError {
  return new CliConfigurationError(
    `Could not create the private file or folder ${path} (${errorCode(cause) ?? 'UNEXPECTED'}). Nothing was sent to Kash.`,
    'Make its folder writable, or name a file in another folder with --out where the command takes it.'
  );
}

/** `<profile>-<key name>`, the name as lower-case letters and digits joined by hyphens. */
function keyStem(profile: string, keyName: string): string {
  const name = keyName
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '');
  return `${profile}-${name === '' ? 'key' : name}`;
}
