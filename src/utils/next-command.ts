/**
 * The one builder of every `kash …` command this CLI tells someone to run.
 *
 * A command typed without this run's settings can act on another key: another
 * profile's, or the one in KASH_API_KEY. Following "rotate the secret again"
 * would then break a webhook receiver nobody meant to touch. So a printed
 * command names what this run used:
 *
 *   --profile   the profile this run read, however it was chosen
 *   --config    the config file, when --config or KASH_CONFIG named it
 *   --base-url  the API host, when --base-url or KASH_BASE_URL named it, or
 *               when this run ignored KASH_BASE_URL (--key-from profile)
 *   --account   the partner account, for the commands that take it
 *   --key-from  where this run's key came from. The key itself is never in it
 *
 * Every printed command starts with `kash` and needs no shell, so an agent
 * that may run nothing else can follow it.
 *
 * `tests/unit/next-command-guard.test.ts` holds the source to it: a command
 * written out by hand fails there unless it is listed with a reason.
 */

import { shellQuote } from './invocation.js';

import type { KeySource } from './key-source.js';

/** What this run acts as. `undefined` where neither a flag nor the environment says. */
export type RunIdentity = {
  readonly profile: string | undefined;
  /** Absolute. */
  readonly configFile: string | undefined;
  readonly baseUrl: string | undefined;
  /** `baseUrl` is the built-in production address, which nobody chose. */
  readonly baseUrlIsDefault: boolean;
  readonly account: string | undefined;
  /** Where this run's key came from. */
  readonly keyFrom: KeySource;
};

/**
 * The key a command must run with, when it is not this run's own: the one the
 * profile holds, or one saved in a file (its absolute path).
 */
export type CommandKey = 'profile' | { readonly file: string };

/** Commands that read neither a profile nor a key. */
const OFFLINE: ReadonlySet<string> = new Set(['--help', 'docs', 'explain', 'schema', 'version']);
/** Commands that read or write the config file and send no key of the caller's. */
const SETTINGS: ReadonlySet<string> = new Set(['auth', 'config', 'setup']);
/** Commands about the config file as a whole, not one profile. */
const ALL_PROFILES: ReadonlySet<string> = new Set(['config profiles', 'config use']);
/** Commands that act with the account secret of the profile, never with a key. */
const ACCOUNT_SECRET: ReadonlySet<string> = new Set([
  'account rotate-secret',
  'keys create',
  'keys revoke',
  'recover',
  'signup',
]);
/** Commands that take `--account` (`actsForAccount` marks them; the guard test compares). */
export const TAKES_ACCOUNT: ReadonlySet<string> = new Set([
  'balance',
  'conversations',
  'portfolio',
  'redeem',
  'requests',
  'trace',
  'trade',
]);

let identity: RunIdentity | undefined;

/** Record what this run acts as. Until then a command is printed as it is. */
export function setRunIdentity(next: RunIdentity | undefined): void {
  identity = next;
}

/**
 * The command line that runs `kash <words>` as this run did. An array is
 * quoted word by word: use it for anything a caller typed. A string is taken
 * as it is, for fixed text and `<placeholders>`.
 */
export function nextCommand(
  words: string | readonly string[],
  options: { readonly key?: CommandKey; readonly profile?: string } = {}
): string {
  const text = typeof words === 'string' ? words : words.map(shellQuote).join(' ');
  const [first = '', second = ''] = text.split(' ');
  if (identity === undefined || OFFLINE.has(first)) {
    return `kash ${text}`;
  }
  const flags: string[] = [];
  const add = (flag: string, value: string | undefined): void => {
    if (value !== undefined) flags.push(flag, shellQuote(value));
  };
  const command = `${first} ${second}`.trim();
  if (!ALL_PROFILES.has(command)) add('--profile', options.profile ?? identity.profile);
  add('--config', identity.configFile);
  // Sign-up makes an account: it asks for an address that nobody chose.
  const noHost = SETTINGS.has(first)
    ? first !== 'setup'
    : first === 'signup' && identity.baseUrlIsDefault;
  if (!noHost) add('--base-url', identity.baseUrl);
  if (TAKES_ACCOUNT.has(first)) add('--account', identity.account);

  const actsWithSecret =
    (ACCOUNT_SECRET.has(command) || ACCOUNT_SECRET.has(first)) && !text.includes(' --self');
  if (!SETTINGS.has(first) && !actsWithSecret) {
    const { key = identity.keyFrom } = options;
    add('--key-from', typeof key === 'object' ? `file:${key.file}` : key);
  }
  return ['kash', ...flags, text].join(' ');
}

/**
 * What to add to a printed command that takes its key from KASH_API_KEY: the
 * variable can hold another key by the time the command is run.
 */
export function sameKeyNote(command: string): string {
  return command.includes(' --key-from env ') ? ' KASH_API_KEY must still hold the same key.' : '';
}
