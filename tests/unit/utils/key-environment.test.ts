/**
 * A key is sent to its own Kash environment, or to a host that is neither.
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KashClient } from '@kashdao/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildClient } from '../../../src/utils/client.js';

import type { GlobalOptions } from '../../../src/utils/global-options.js';

vi.mock('@kashdao/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kashdao/sdk')>()),
  KashClient: vi.fn(),
}));

const LIVE = `kash_live_${'l'.repeat(32)}`;
const TEST = `kash_test_${'t'.repeat(32)}`;
const PRODUCTION = 'https://api.kash.bot/v1';
const STAGING = 'https://api-staging.kash.bot/v1';
const originalEnv = { ...process.env };

describe('buildClient: a key and the other environment', () => {
  let configPath: string;
  const globals = (baseUrl?: string): GlobalOptions => ({ configPath, baseUrl }) as GlobalOptions;
  const sentKey = (): unknown =>
    (vi.mocked(KashClient).mock.lastCall?.[0] as { apiKey?: string } | undefined)?.apiKey;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE']) delete process.env[name];
    configPath = join(mkdtempSync(join(tmpdir(), 'kash-env-')), 'config.json');
    vi.mocked(KashClient).mockClear();
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it.each([
    [LIVE, STAGING],
    [LIVE, 'https://API-STAGING.kash.bot./v1/'],
    [TEST, PRODUCTION],
  ])('%s to %s is refused, whatever sets the address', async (apiKey, baseUrl) => {
    process.env['KASH_API_KEY'] = apiKey;
    const refused = { code: 'CONFIGURATION', message: expect.stringContaining('not sent') };
    await expect(
      buildClient({ requireAuth: true, globals: globals(baseUrl) })
    ).rejects.toMatchObject(refused);

    const profiles = { default: { baseUrl } };
    writeFileSync(configPath, JSON.stringify({ version: 1, profiles }));
    await expect(buildClient({ requireAuth: true, globals: globals() })).rejects.toMatchObject(
      refused
    );
    expect(KashClient).not.toHaveBeenCalled();
  });

  it.each([
    [LIVE, PRODUCTION],
    [TEST, STAGING],
    [LIVE, 'http://127.0.0.1:3000/v1'],
    [TEST, 'https://mirror.example.com/v1'],
  ])('%s to %s is sent', async (apiKey, baseUrl) => {
    process.env['KASH_API_KEY'] = apiKey;
    await buildClient({ requireAuth: true, globals: globals(baseUrl) });
    expect(sentKey()).toBe(apiKey);
  });

  it('a command that needs no key goes on without it', async () => {
    process.env['KASH_API_KEY'] = LIVE;
    await buildClient({ globals: globals(STAGING) });
    expect(KashClient).toHaveBeenCalledOnce();
    expect(sentKey()).toBeUndefined();
  });
});
