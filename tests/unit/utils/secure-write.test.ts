/**
 * `writeFileAtomic` is how the CLI persists the agent account secret and
 * API keys (AS-68). Each test writes into its own temp directory.
 */

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CliConfigurationError } from '../../../src/errors.js';
import { writeFileAtomic } from '../../../src/utils/secure-write.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'kash-cli-secure-write-'));
}

describe('writeFileAtomic', () => {
  afterEach(() => {
    vi.mocked(rename).mockClear();
  });

  it('writes the contents and leaves no temp file behind', async () => {
    const dir = tempDir();
    const target = join(dir, 'config.json');

    await writeFileAtomic(target, '{"a":1}');

    expect(readFileSync(target, 'utf8')).toBe('{"a":1}');
    expect(readdirSync(dir)).toEqual(['config.json']);
    // Positive control: the write went through the rename, so the
    // failure test below injects its fault on the path actually taken.
    expect(vi.mocked(rename)).toHaveBeenCalledTimes(1);
  });

  it('a failed rename leaves the previous file intact and no temp file (AS-68)', async () => {
    const dir = tempDir();
    const target = join(dir, 'config.json');
    writeFileSync(target, 'previous', 'utf8');
    vi.mocked(rename).mockRejectedValueOnce(
      Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' })
    );

    await expect(writeFileAtomic(target, 'next')).rejects.toMatchObject({ code: 'EXDEV' });

    expect(readFileSync(target, 'utf8')).toBe('previous');
    expect(readdirSync(dir)).toEqual(['config.json']);
  });

  it.skipIf(process.platform === 'win32')(
    'a rewrite of a 0644 file lands at 0600 (AS-68, POSIX only)',
    async () => {
      const dir = tempDir();
      const target = join(dir, 'config.json');
      writeFileSync(target, 'loose', 'utf8');
      chmodSync(target, 0o644);
      expect(statSync(target).mode & 0o777).toBe(0o644);

      await writeFileAtomic(target, 'tight');

      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(readFileSync(target, 'utf8')).toBe('tight');
    }
  );

  it.skipIf(process.platform === 'win32')('honours an explicit mode', async () => {
    const dir = tempDir();
    const target = join(dir, 'export.json');

    await writeFileAtomic(target, 'x', 0o640);

    expect(statSync(target).mode & 0o777).toBe(0o640);
  });

  it('refuses a missing parent directory without creating anything', async () => {
    const dir = tempDir();
    const target = join(dir, 'missing', 'config.json');

    await expect(writeFileAtomic(target, 'x')).rejects.toMatchObject({ code: 'ENOENT' });

    expect(readdirSync(dir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'AS-86: a symlinked target is written through: the link stays, the file it names is replaced',
    async () => {
      const dir = tempDir();
      const real = join(dir, 'dotfiles', 'config.json');
      mkdirSync(join(dir, 'dotfiles'));
      writeFileSync(real, 'old', { mode: 0o600 });
      const link = join(dir, 'config.json');
      symlinkSync(real, link);

      await writeFileAtomic(link, 'new');

      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(real, 'utf8')).toBe('new');
      expect(statSync(real).mode & 0o777).toBe(0o600);
      // No temp file is left on either side of the link.
      expect(readdirSync(dir)).toEqual(['config.json', 'dotfiles']);
      expect(readdirSync(join(dir, 'dotfiles'))).toEqual(['config.json']);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'AS-86: a link to nothing is refused, and nothing is created',
    async () => {
      const dir = tempDir();
      const link = join(dir, 'config.json');
      symlinkSync(join(dir, 'gone.json'), link);

      await expect(writeFileAtomic(link, 'x')).rejects.toBeInstanceOf(CliConfigurationError);
      expect(readdirSync(dir)).toEqual(['config.json']);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    }
  );
});
