/**
 * `--key-from`: which API key one command sends, whatever else is set.
 *
 *   profile       the key stored in the profile, at the profile's own address
 *   env           the key in KASH_API_KEY
 *   file:<path>   the key in a private file, as `kash keys create` saves it
 *
 * Without the flag KASH_API_KEY wins over the profile. With it, a source that
 * holds no key stops the command: another key is never used in its place.
 */

import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

import { CliError, CliValidationError, EXIT_CODES } from '../errors.js';

import { storedProfileSchema } from './config-file.js';
import { errorCode } from './physical-path.js';
import { holdsCredential } from './scrub.js';

/** `file:` is followed by an absolute path. */
export type KeySource = 'profile' | 'env' | `file:${string}`;

const FILE = 'file:';

/** Read the flag's value. What was typed is never repeated: it can be a key. */
export function parseKeySource(raw: string): KeySource {
  if (raw === 'profile' || raw === 'env') return raw;
  const path = raw.startsWith(FILE) ? raw.slice(FILE.length) : '';
  // A key typed after `file:` is a name with no folder.
  const isKey = basename(path) === path && holdsCredential(path);
  if (path !== '' && !isKey) return `${FILE}${resolve(path)}`;
  throw new CliValidationError(
    '--key-from must be profile, env or file:<path>.',
    'It takes no key: a shell history and a process list would keep it. Save the key in a private file and pass file:<path>.',
    'key-from'
  );
}

/** The path of a `file:` source, `undefined` for the others. */
function pathOf(source: KeySource): string | undefined {
  return source.startsWith(FILE) ? source.slice(FILE.length) : undefined;
}

/** The key in the file a source names; `undefined` when it names none. */
export async function readKeyFile(source: KeySource | undefined): Promise<string | undefined> {
  const path = source === undefined ? undefined : pathOf(source);
  if (path === undefined) return undefined;
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (cause) {
    throw noKeyIn(
      `The key file ${path} could not be read (${errorCode(cause) ?? 'UNEXPECTED'}).`,
      'Check the path and write it in full: a shell does not expand ~ after file:.'
    );
  }
  const key = text.trim();
  if (key === '') throw noKeyIn(`The key file ${path} is empty.`, 'Name the file that holds it.');
  if (/\s/u.test(key) || !storedProfileSchema.shape.apiKey.safeParse(key).success) {
    throw noKeyIn(
      `The key file ${path} does not hold one Kash API key and nothing else.`,
      'Name a file such as `keyFile` in the answer of `keys create`.'
    );
  }
  return key;
}

/** The error of a named source that holds no key, for a command about to send one. */
export function noKeyInSource(source: KeySource, profile: string): CliError {
  return source === 'env'
    ? noKeyIn(
        '--key-from env was given, and KASH_API_KEY is not set or is empty.',
        'Set KASH_API_KEY to the key this command is for.'
      )
    : noKeyIn(
        `--key-from profile was given, and the profile "${profile}" holds no API key.`,
        'Name the profile that holds it with --profile, or another source.'
      );
}

function noKeyIn(problem: string, suggestion: string): CliError {
  return new CliError(`${problem} Nothing was sent to Kash.`, {
    code: 'AUTH_REQUIRED',
    exitCode: EXIT_CODES.AUTH,
    suggestion,
    actionsOverride: [],
  });
}
