/**
 * AS-90: the lock of a file sits beside its real path, so two links to one
 * config file (or one account file) share one lock and two `kash`
 * processes that name the file differently still exclude each other.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { withFileLock } from '../../../src/utils/file-lock.js';

const links = process.platform === 'win32' ? describe.skip : describe;

links('AS-90: the lock is taken on the real path', () => {
  it('two links to one file take the same lock, beside the file they name', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kash-cli-lock-')));
    const real = join(root, 'real', 'config.json');
    mkdirSync(join(root, 'real'));
    writeFileSync(real, '{}');
    mkdirSync(join(root, 'a'));
    mkdirSync(join(root, 'b'));
    const linkA = join(root, 'a', 'config.json');
    const linkB = join(root, 'b', 'config.json');
    symlinkSync(real, linkA);
    symlinkSync(real, linkB);

    const seen = await withFileLock(join(root, 'a'), linkA, async () => ({
      real: existsSync(`${real}.lock`),
      a: existsSync(`${linkA}.lock`),
      b: existsSync(`${linkB}.lock`),
    }));

    // The lock is the real file's, so a writer through the other link finds it.
    expect(seen).toEqual({ real: true, a: false, b: false });
    expect(existsSync(`${real}.lock`)).toBe(false);
  });

  it('control: a plain file is locked beside itself', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kash-cli-lock-')));
    const file = join(root, 'config.json');
    writeFileSync(file, '{}');
    expect(await withFileLock(root, file, async () => existsSync(`${file}.lock`))).toBe(true);
  });
});
