/**
 * Atomic, owner-only file writes.
 *
 * The CLI keeps API keys in its config file and each agent account's
 * secret in that account's own file (`agent-account-store.ts`), so a write
 * of either must never:
 *
 *   - leave a torn file behind (a crash or a full disk mid-write would lose
 *     the secret, and with it the account);
 *   - expose the contents at a looser mode, even briefly (`writeFile` then
 *     `chmod` creates a new file at the umask mode until the chmod runs,
 *     and a rewrite keeps whatever mode the old file had).
 *
 * So the contents go to a temp file beside the target, created exclusively
 * at `mode`, flushed to disk, and renamed over the target. `rename` within
 * one directory is atomic on POSIX and replaces the target on Windows, so a
 * reader sees either the old file or the new one, and the new one already
 * carries `mode`.
 *
 * A target that is a symbolic link is written through: the temp file goes
 * beside the file the link resolves to, and replaces that file, so the link
 * stays a link and the one copy the user keeps (a dotfiles checkout, a
 * backed-up volume) stays current. Replacing the link with a regular file
 * instead would leave that copy silently stale, holding an older secret
 * state, while the CLI wrote elsewhere. Following the link puts the data
 * nowhere the user did not choose: only the owner can create a link in the
 * CLI's 0700 directories. A link to nothing is refused rather than guessed.
 */

import { randomBytes } from 'node:crypto';
import { chmod, lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';

import { CliConfigurationError } from '../errors.js';

import { isAbsent, physicalPath } from './physical-path.js';

/** Owner read and write only. */
export const OWNER_ONLY_MODE = 0o600;

/** Random bytes in a temp file's name, after the pid: `<target>.<pid>.<hex>.tmp`. */
const TEMP_ID_BYTES = 6;
const TEMP_SUFFIX = new RegExp(`^\\.\\d+\\.[0-9a-f]{${String(TEMP_ID_BYTES * 2)}}\\.tmp$`, 'u');

/**
 * Whether the directory entry `entry` is a temp file {@link writeFileAtomic}
 * created for the target named `target` in the same directory (one a crash
 * left behind), and not any other file.
 */
export function isAtomicTempFileOf(entry: string, target: string): boolean {
  return entry.startsWith(`${target}.`) && TEMP_SUFFIX.test(entry.slice(target.length));
}

/**
 * Write `contents` to `target` atomically at `mode` (default `0600`),
 * through a symbolic link to the file it names (module header).
 *
 * The parent directory must exist. On any failure the temp file is removed
 * and the error is rethrown; the previous file, if any, is left as it was.
 */
export async function writeFileAtomic(
  target: string,
  contents: string,
  mode: number = OWNER_ONLY_MODE
): Promise<void> {
  const path = await resolveWriteTarget(target);
  const tempPath = `${path}.${String(process.pid)}.${randomBytes(TEMP_ID_BYTES).toString('hex')}.tmp`;
  let handle: FileHandle | undefined;
  try {
    // 'wx': fail rather than follow or reuse anything already at the temp path.
    handle = await open(tempPath, 'wx', mode);
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, path);
  } catch (cause) {
    await handle?.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw cause;
  }
  await syncDirectory(dirname(path));
  // The temp file was created at `mode` less the umask; set it exactly.
  await chmodBestEffort(path, mode);
}

/**
 * The file a write to `target` replaces: `target` itself, or the file it
 * resolves to when it is (or sits under) a symbolic link. A link whose
 * target does not exist is refused.
 */
async function resolveWriteTarget(target: string): Promise<string> {
  try {
    return await physicalPath(target);
  } catch (cause) {
    if (!isAbsent(cause)) throw cause;
  }
  let dangling = false;
  try {
    dangling = (await lstat(target)).isSymbolicLink();
  } catch (cause) {
    if (!isAbsent(cause)) throw cause;
  }
  if (dangling) {
    throw new CliConfigurationError(
      `${target} is a symbolic link to a file that does not exist.`,
      'Point the link at an existing file, or remove the link, then re-run.'
    );
  }
  return target;
}

/**
 * Flush the directory entry so the rename itself survives a power loss.
 * Best-effort: Windows cannot open a directory, and some filesystems refuse
 * to sync one. The data is already on disk either way.
 */
async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: FileHandle | undefined;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch {
    // Best-effort, as above.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * `chmod`, ignoring failure. Windows and some network or FAT volumes do not
 * support POSIX modes; the data still landed, only the mode could not be
 * tightened.
 */
export async function chmodBestEffort(target: string, mode: number): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    await chmod(target, mode);
  } catch {
    // Best-effort, as above.
  }
}
