/**
 * Where a one-time value may be written, and what is left of one that could
 * not be saved.
 */

import { linkSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isProfileName } from '../../../src/utils/profile-name.js';
import { reserveKeyFile, reserveWebhookSecretFile } from '../../../src/utils/secret-files.js';
import { reserveOwnerOnlyFile } from '../../../src/utils/secure-write.js';

const folder = (): string => mkdtempSync(join(tmpdir(), 'kash-secret-files-'));

/** Large enough that a write of it can be seen while it runs. */
const LARGE = 'x'.repeat(64 * 1024 * 1024);

describe('a profile named . or ..', () => {
  it.each(['.', '..'])('%s is not a profile name', (name) => {
    expect(isProfileName(name)).toBe(false);
  });

  it.each(['...', '.a', 'a..b'])('%s still is', (name) => {
    expect(isProfileName(name)).toBe(true);
  });

  // The second layer, with the first bypassed.
  it.each(['.', '..'])('%s: a file still goes in the private folder', async (profile) => {
    const configFile = join(folder(), 'config.json');
    const files = [
      await reserveWebhookSecretFile({ configFile, profile }),
      await reserveKeyFile({ configFile, profile, keyName: '..', out: undefined }),
    ];
    for (const file of files) {
      expect(dirname(file.path)).toBe(`${configFile}.keys`);
      await file.discard();
    }
  });
});

describe('a reserved file that can no longer be used', () => {
  it('moved before the save: the value is written nowhere', async () => {
    const path = join(folder(), 'a.key');
    const file = await reserveOwnerOnlyFile(path);
    renameSync(path, `${path}.moved`);
    // Watched while it is refused: a value written and then cut is still a value written.
    let settled = false;
    let largest = 0;
    const refused = expect(file.save(LARGE))
      .rejects.toMatchObject({ code: 'CONFIGURATION' })
      .finally(() => (settled = true));
    while (!settled) {
      largest = Math.max(largest, statSync(`${path}.moved`).size);
      await new Promise(setImmediate);
    }
    await refused;
    expect(largest).toBe(0);
  });

  it('removed while saving: no other name of the file keeps the value', async () => {
    const path = join(folder(), 'a.key');
    const file = await reserveOwnerOnlyFile(path);
    linkSync(path, `${path}.other`);
    // Saved, and only then found gone: the path is checked again after the write.
    const saving = file.save(LARGE);
    while (readFileSync(`${path}.other`).length === 0) await new Promise(setImmediate);
    rmSync(path);
    await expect(saving).rejects.toMatchObject({ code: 'CONFIGURATION' });
    expect(readFileSync(`${path}.other`, 'utf8')).toBe('');
  });
});
