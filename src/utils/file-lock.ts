/**
 * A cross-process lock for a read-modify-write of one file.
 *
 * The lock is `<file>.lock`, created with `open(..., 'wx')`, which only one
 * process can do; it records the holder's pid and start time for whoever
 * finds it. A waiter retries every 25 to 100 ms for 5 s, then fails with
 * CONFIGURATION. A lock left for more than 30 s by a process that died is
 * removed and taken over. Two waiters can both judge the same lock stale;
 * the window is the few milliseconds between `stat` and `unlink`, and only
 * after a writer died, so it is accepted rather than paying for a lease.
 *
 * The lock sits beside the file's real path (symbolic links resolved), so
 * two links to one file share one lock.
 *
 * Callers that hold two locks take them in one fixed order (the config
 * file's, then an agent account file's), so two writers never wait on each
 * other.
 */

import { mkdir, open, stat, unlink } from 'node:fs/promises';

import { causeMessage, CliConfigurationError } from '../errors.js';

import { errorCode, isAbsent, physicalPath } from './physical-path.js';
import { chmodBestEffort, OWNER_ONLY_MODE } from './secure-write.js';

/** How long a writer waits for the lock before giving up. */
const LOCK_TIMEOUT_MS = 5_000;
/** A lock this old belongs to a writer that died: a write holds it for milliseconds. */
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MIN_MS = 25;
const LOCK_RETRY_JITTER_MS = 75;

/** Owner-only directory mode for the directories that hold credentials. */
export const OWNER_ONLY_DIR_MODE = 0o700;

/**
 * Run `work` holding the lock of `file`: `<real path of file>.lock`. `dir`
 * (the file's directory) is created at `0700` first.
 */
export async function withFileLock<T>(
  dir: string,
  file: string,
  work: () => Promise<T>
): Promise<T> {
  await ensureOwnerOnlyDir(dir);
  const lockPath = `${await realPathOf(file)}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    if (await tryAcquireLock(lockPath)) break;
    if (await removeStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new CliConfigurationError(
        `another kash process is writing ${file}`,
        `Wait for it to finish and retry. If no kash process is running, delete ${lockPath}.`
      );
    }
    await sleep(LOCK_RETRY_MIN_MS + Math.floor(Math.random() * LOCK_RETRY_JITTER_MS));
  }
  try {
    return await work();
  } finally {
    await unlink(lockPath).catch(() => undefined);
  }
}

/**
 * The real path of `file`, its links resolved. A file that does not exist
 * yet is locked by the path given: its lock is then created through the
 * same directory, which is one place however the directory is reached (a
 * link to nothing is refused by the write that follows).
 */
async function realPathOf(file: string): Promise<string> {
  try {
    return await physicalPath(file);
  } catch (cause) {
    if (isAbsent(cause)) return file;
    throw new CliConfigurationError(
      `Failed to resolve ${file} to lock it: ${causeMessage(cause)}`,
      'Verify the config directory and its links are readable.'
    );
  }
}

/** Create `dir` (and its parents) at `0700`, and tighten it if it already existed. */
export async function ensureOwnerOnlyDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
  await chmodBestEffort(dir, OWNER_ONLY_DIR_MODE);
}

/** Create the lock file; `false` when another process holds it. */
async function tryAcquireLock(lockPath: string): Promise<boolean> {
  try {
    const handle = await open(lockPath, 'wx', OWNER_ONLY_MODE);
    try {
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
        'utf8'
      );
    } finally {
      await handle.close();
    }
    return true;
  } catch (cause) {
    if (errorCode(cause) === 'EEXIST') return false;
    throw new CliConfigurationError(
      `Failed to lock ${lockPath}: ${(cause as Error).message}`,
      'Verify the config directory is writable.'
    );
  }
}

/** Remove the lock when it is older than {@link LOCK_STALE_MS}; `true` when the caller may retry at once. */
async function removeStaleLock(lockPath: string): Promise<boolean> {
  let mtimeMs: number;
  try {
    ({ mtimeMs } = await stat(lockPath));
  } catch (cause) {
    // Released between our attempt and the stat: retry at once.
    if (errorCode(cause) === 'ENOENT') return true;
    throw cause;
  }
  if (Date.now() - mtimeMs <= LOCK_STALE_MS) return false;
  await unlink(lockPath).catch((cause: unknown) => {
    if (errorCode(cause) !== 'ENOENT') throw cause;
  });
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
