/**
 * The one way this CLI turns a path into the file the kernel reads and
 * writes. Every reader and writer of the config and its agent accounts
 * resolves through here, so no two of them can name different files for
 * one path.
 *
 * The native `realpath` alone is not enough: on macOS it passes through a
 * regular file as though it were a directory (`cfg.json/.`,
 * `cfg.json/../cfg.json` and `file/../cfg.json` all resolve), while the
 * kernel's own lookup refuses those paths with ENOTDIR, so `readFile` saw
 * no config while the resolver named the real one. A path resolves here
 * only when the kernel's lookup of the path itself reaches the same file.
 */

import { realpathSync, statSync, type Stats } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';

import { CliConfigurationError } from '../errors.js';

/** The `code` of a Node system error, when it has one. */
export function errorCode(cause: unknown): string | undefined {
  if (cause === null || typeof cause !== 'object' || !('code' in cause)) return undefined;
  const { code } = cause;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Whether a failed file operation means the path names nothing: absent
 * (ENOENT), or reached through a regular file (ENOTDIR), under which
 * nothing can exist. A fact about the path, not an unread value.
 */
export function isAbsent(cause: unknown): boolean {
  const code = errorCode(cause);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * The physical path of `path`, links resolved, when the kernel's lookup of
 * `path` reaches that same file. Throws the kernel's error when it does not
 * (ENOTDIR for a path through a regular file, which `isAbsent` reads as
 * absence), and a configuration error should the two name different files.
 */
export function physicalPathSync(path: string): string {
  const real = realpathSync.native(path);
  assertSameFile(path, real, statSync(path), statSync(real));
  return real;
}

/** `physicalPathSync`, without blocking. */
export async function physicalPath(path: string): Promise<string> {
  const real = await realpath(path);
  assertSameFile(path, real, await stat(path), await stat(real));
  return real;
}

function assertSameFile(path: string, real: string, opened: Stats, resolved: Stats): void {
  if (opened.dev !== resolved.dev || opened.ino !== resolved.ino) {
    throw new CliConfigurationError(
      `${path} resolves to ${real}, but the system opens a different file at ${path}.`,
      'Verify the path and its links are not changing while the command runs.'
    );
  }
}
