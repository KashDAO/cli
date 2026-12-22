/**
 * The one path resolution every config reader and writer shares (AS-93):
 * a path resolves only when the kernel's own lookup reaches the file the
 * native `realpath` names.
 */

import {
  mkdtempSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type PathLike,
} from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CliConfigurationError } from '../../../src/errors.js';
import {
  errorCode,
  isAbsent,
  physicalPath,
  physicalPathSync,
} from '../../../src/utils/physical-path.js';

// Pass-through spies: every test sees the real file system unless it
// redirects one stat, which is how the race test below stands in for a path
// whose links change between `realpath` and `stat`.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

function tmpDir(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'kash-cli-physical-path-')));
}

describe('physicalPath', () => {
  it('AS-93: resolves a file and a link to it to the same physical file', async () => {
    const dir = tmpDir();
    const file = join(dir, 'cfg.json');
    writeFileSync(file, '{}');
    symlinkSync(file, join(dir, 'link.json'));
    for (const path of [file, join(dir, 'link.json')]) {
      expect(physicalPathSync(path)).toBe(file);
      expect(await physicalPath(path)).toBe(file);
    }
  });

  it('AS-93: refuses, as absent, a path the kernel opens through a regular file', async () => {
    const dir = tmpDir();
    const file = join(dir, 'cfg.json');
    writeFileSync(file, '{}');
    for (const path of [`${file}/`, `${file}/.`, `${file}/../cfg.json`]) {
      let syncCause: unknown;
      try {
        physicalPathSync(path);
      } catch (cause) {
        syncCause = cause;
      }
      expect(errorCode(syncCause)).toBe('ENOTDIR');
      expect(isAbsent(syncCause)).toBe(true);
      const asyncCause: unknown = await physicalPath(path).catch((cause: unknown) => cause);
      expect(errorCode(asyncCause)).toBe('ENOTDIR');
    }
  });

  it('AS-93: a missing path is absent; a permission error is not', () => {
    expect(isAbsent({ code: 'ENOENT' })).toBe(true);
    expect(isAbsent({ code: 'EACCES' })).toBe(false);
    expect(isAbsent(new Error('no code'))).toBe(false);
  });

  describe('when the opened file is not the resolved one', () => {
    const actualFs = vi.importActual<typeof import('node:fs')>('node:fs');
    const actualFsPromises = vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

    afterEach(() => {
      vi.mocked(statSync).mockReset();
      vi.mocked(stat).mockReset();
    });

    /**
     * A link to `cfg.json` whose kernel lookup is redirected to `other.json`:
     * `realpath` names `cfg.json`, `stat(link)` reaches another file, as when
     * the link is swapped between the two reads. Deterministic: no timing.
     */
    async function swappedLink(): Promise<{ link: string; real: string }> {
      const dir = tmpDir();
      const real = join(dir, 'cfg.json');
      const other = join(dir, 'other.json');
      const link = join(dir, 'link.json');
      writeFileSync(real, '{}');
      writeFileSync(other, '{}');
      symlinkSync(real, link);
      const fs = await actualFs;
      const fsPromises = await actualFsPromises;
      vi.mocked(statSync).mockClear();
      vi.mocked(stat).mockClear();
      const redirect = (path: PathLike): PathLike => (path === link ? other : path);
      vi.mocked(statSync).mockImplementation(((path: PathLike) =>
        fs.statSync(redirect(path))) as typeof statSync);
      vi.mocked(stat).mockImplementation(((path: PathLike) =>
        fsPromises.stat(redirect(path))) as typeof stat);
      return { link, real };
    }

    const refusal = (link: string, real: string): string =>
      `${link} resolves to ${real}, but the system opens a different file at ${link}.`;

    it('AS-93: physicalPathSync refuses with a configuration error', async () => {
      const { link, real } = await swappedLink();
      let cause: unknown;
      try {
        physicalPathSync(link);
      } catch (err) {
        cause = err;
      }
      expect(cause).toBeInstanceOf(CliConfigurationError);
      expect(cause).toMatchObject({ code: 'CONFIGURATION', message: refusal(link, real) });
      // Positive control: the fault sits on the reads actually taken.
      expect(vi.mocked(statSync).mock.calls.map(([path]) => path)).toEqual([link, real]);
    });

    it('AS-93: physicalPath refuses with a configuration error', async () => {
      const { link, real } = await swappedLink();
      const cause: unknown = await physicalPath(link).catch((err: unknown) => err);
      expect(cause).toBeInstanceOf(CliConfigurationError);
      expect(cause).toMatchObject({ code: 'CONFIGURATION', message: refusal(link, real) });
      expect(vi.mocked(stat).mock.calls.map(([path]) => path)).toEqual([link, real]);
    });
  });
});
