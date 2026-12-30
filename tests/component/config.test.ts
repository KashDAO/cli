/**
 * Component tests for `kash config show / set / profiles / use`.
 *
 * Each test points the command at an isolated temp config via the
 * `--config <path>` flag so $HOME never gets touched.
 */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { profilesCommand } from '../../src/commands/config/profiles.js';
import { setConfigCommand } from '../../src/commands/config/set.js';
import { showConfigCommand } from '../../src/commands/config/show.js';
import { useProfileCommand } from '../../src/commands/config/use.js';
import { setKeyCommand } from '../../src/commands/auth/set-key.js';
import { statusCommand } from '../../src/commands/auth/status.js';
import { exportConfigCommand } from '../../src/commands/config/export.js';
import { configureOutput } from '../../src/utils/output.js';
import { agentAccountFile } from '../../src/utils/agent-account-store.js';

import { writeProfile } from './agent-account-fixtures.js';
import { captureStreams, parseJsonStdout, runViaProgram, wrapInProgram } from './harness.js';

function tmpConfigPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'kash-cli-config-test-')), 'config.json');
}

const originalEnv = { ...process.env };

describe('kash config show', () => {
  let teardown: () => void;
  let capture: { stdout: string; stderr: string };

  beforeEach(() => {
    delete process.env['KASH_API_KEY'];
    delete process.env['KASH_PROFILE'];
    delete process.env['KASH_BASE_URL'];
    const c = captureStreams();
    teardown = c.restore;
    capture = c.capture;
    configureOutput({ quiet: false, noColor: true });
  });
  afterEach(() => {
    teardown();
    process.env = { ...originalEnv };
  });

  it('reports defaults when the file is empty', async () => {
    const path = tmpConfigPath();
    const { program, leafName } = wrapInProgram(showConfigCommand);
    await runViaProgram(program, leafName, [], ['--config', path, '--json']);

    const json = parseJsonStdout(capture) as {
      profile: string;
      baseUrl: string;
      sources: { profile: string };
    };
    expect(json.profile).toBe('default');
    expect(json.baseUrl).toBe('https://api.kash.bot/v1');
    expect(json.sources.profile).toBe('default');
  });
});

describe('kash config set', () => {
  let teardown: () => void;
  let capture: { stdout: string; stderr: string };

  beforeEach(() => {
    delete process.env['KASH_API_KEY'];
    delete process.env['KASH_PROFILE'];
    const c = captureStreams();
    teardown = c.restore;
    capture = c.capture;
    configureOutput({ quiet: false, noColor: true });
  });
  afterEach(() => {
    teardown();
    process.env = { ...originalEnv };
  });

  it('sets baseUrl on the named profile', async () => {
    const path = tmpConfigPath();
    const { program, leafName } = wrapInProgram(setConfigCommand);
    await runViaProgram(
      program,
      leafName,
      ['baseUrl', 'https://api-staging.kash.bot/v1'],
      ['--config', path, '--profile', 'staging', '--json']
    );

    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as {
      profiles: Record<string, { baseUrl?: string }>;
    };
    expect(onDisk.profiles['staging']!.baseUrl).toBe('https://api-staging.kash.bot/v1');
  });

  // RED before 0.5.1: `--json` answered with the whole key.
  it.each([[[]], [['--json']]])('stores an API key and never prints it (%j)', async (globals) => {
    const path = tmpConfigPath();
    const key = `kash_test_${'a1B2'.repeat(8)}`;
    const { program, leafName } = wrapInProgram(setConfigCommand);
    await runViaProgram(program, leafName, ['apiKey', key], ['--config', path, ...globals]);
    expect(readFileSync(path, 'utf8')).toContain(key);
    expect(capture.stdout + capture.stderr).not.toContain(key);
  });

  it('rejects an unknown key with INVALID_INPUT', async () => {
    const path = tmpConfigPath();
    const { program, leafName } = wrapInProgram(setConfigCommand);
    await expect(
      runViaProgram(program, leafName, ['nope', 'value'], ['--config', path])
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('rejects the retired defaultChain key with INVALID_INPUT', async () => {
    const path = tmpConfigPath();
    const { program, leafName } = wrapInProgram(setConfigCommand);
    await expect(
      runViaProgram(program, leafName, ['defaultChain', 'solana:devnet'], ['--config', path])
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('stores a per-profile apiVersion', async () => {
    const path = tmpConfigPath();
    const { program, leafName } = wrapInProgram(setConfigCommand);
    await runViaProgram(program, leafName, ['apiVersion', '2026-04-29'], ['--config', path]);

    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as {
      profiles: Record<string, { apiVersion?: string }>;
    };
    expect(onDisk.profiles['default']!.apiVersion).toBe('2026-04-29');
  });
});

describe('kash config profiles + use', () => {
  let teardown: () => void;
  let capture: { stdout: string; stderr: string };

  beforeEach(() => {
    delete process.env['KASH_API_KEY'];
    delete process.env['KASH_PROFILE'];
    const c = captureStreams();
    teardown = c.restore;
    capture = c.capture;
    configureOutput({ quiet: false, noColor: true });
  });
  afterEach(() => {
    teardown();
    process.env = { ...originalEnv };
  });

  it('lists every profile and surfaces the active one', async () => {
    const path = tmpConfigPath();
    // Seed two profiles.
    const setProgram = wrapInProgram(setKeyCommand);
    await runViaProgram(
      setProgram.program,
      setProgram.leafName,
      ['kash_test_aaaaaaaaaaaaaaaaa'],
      ['--config', path, '--profile', 'staging']
    );
    await runViaProgram(
      setProgram.program,
      setProgram.leafName,
      ['kash_live_bbbbbbbbbbbbbbbbb'],
      ['--config', path, '--profile', 'prod']
    );

    capture.stdout = '';
    capture.stderr = '';

    const { program, leafName } = wrapInProgram(profilesCommand);
    await runViaProgram(program, leafName, [], ['--config', path, '--json']);
    const json = parseJsonStdout(capture) as { current: string; profiles: string[] };
    expect(json.profiles).toEqual(['prod', 'staging']);
    expect(json.current).toBe('default');
  });

  it('use writes currentProfile to disk', async () => {
    const path = tmpConfigPath();
    const setProgram = wrapInProgram(setKeyCommand);
    await runViaProgram(
      setProgram.program,
      setProgram.leafName,
      ['kash_live_bbbbbbbbbbbbbbbbb'],
      ['--config', path, '--profile', 'prod']
    );

    const useProgram = wrapInProgram(useProfileCommand);
    await runViaProgram(useProgram.program, useProgram.leafName, ['prod'], ['--config', path]);

    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { currentProfile: string };
    expect(onDisk.currentProfile).toBe('prod');
  });
});

describe('the account secret is never displayed (AS-67)', () => {
  const SECRET = 'eXrdgfRnX2OzVqxbhFBQwtSPU6eVMTfNraPBXwKZKgg';
  const SIGNUP_ID = 'e4d8ff19-bae5-474a-ba55-fb23d6653a8e';
  let teardown: () => void;
  let capture: { stdout: string; stderr: string };

  beforeEach(() => {
    delete process.env['KASH_API_KEY'];
    delete process.env['KASH_PROFILE'];
    delete process.env['KASH_BASE_URL'];
    delete process.env['KASH_CONFIG'];
    const c = captureStreams();
    teardown = c.restore;
    capture = c.capture;
    configureOutput({ quiet: false, noColor: true });
  });
  afterEach(() => {
    teardown();
    process.env = { ...originalEnv };
  });

  /** Every 4-character window of the secret that appears in `text`. */
  function secretWindowsIn(text: string): string[] {
    const found: string[] = [];
    for (let i = 0; i + 4 <= SECRET.length; i += 1) {
      const window = SECRET.slice(i, i + 4);
      if (text.includes(window)) found.push(window);
    }
    return found;
  }

  function seedAgentProfile(): string {
    const path = tmpConfigPath();
    writeProfile(path, {
      apiKey: 'kash_test_agentkeyagentkey1234',
      baseUrl: 'https://api-staging.kash.bot/v1',
      signupId: SIGNUP_ID,
      accountSecret: SECRET,
    });
    return path;
  }

  async function run(
    leaf: typeof showConfigCommand,
    argv: string[],
    globals: string[]
  ): Promise<string> {
    capture.stdout = '';
    capture.stderr = '';
    const { program, leafName } = wrapInProgram(leaf);
    await runViaProgram(program, leafName, argv, globals);
    return `${capture.stdout}\n${capture.stderr}`;
  }

  it('config show, auth status and config export never print any part of the secret', async () => {
    // Positive control: the scanner finds a window in text that holds one.
    expect(secretWindowsIn(`id ${SECRET.slice(17, 21)} end`)).toEqual([SECRET.slice(17, 21)]);

    const path = seedAgentProfile();
    const outPath = join(mkdtempSync(join(tmpdir(), 'kash-cli-redaction-')), 'export.json');
    const outputs: Record<string, string> = {
      'config show': await run(showConfigCommand, [], ['--config', path]),
      'config show --json': await run(showConfigCommand, [], ['--config', path, '--json']),
      'auth status': await run(statusCommand, [], ['--config', path]),
      'auth status --json': await run(statusCommand, [], ['--config', path, '--json']),
      'config export': await run(exportConfigCommand, [], ['--config', path]),
      'config export --json': await run(exportConfigCommand, [], ['--config', path, '--json']),
      'config export --out': `${await run(exportConfigCommand, ['--out', outPath], ['--config', path])}\n${readFileSync(outPath, 'utf8')}`,
    };

    for (const [command, output] of Object.entries(outputs)) {
      expect(secretWindowsIn(output), command).toEqual([]);
    }
    // The views say what is stored: the id, and "stored" for the secret.
    for (const command of ['config show', 'auth status']) {
      expect(outputs[command], command).toContain(SIGNUP_ID);
      expect(outputs[command], command).toMatch(/Account secret\s+stored/);
    }
    for (const command of ['config show --json', 'auth status --json']) {
      const json = JSON.parse(outputs[command]!.trim()) as { agentAccount: unknown };
      expect(json.agentAccount, command).toEqual({
        signupId: SIGNUP_ID,
        secretStored: true,
        signupPending: false,
        file: agentAccountFile(path, 'default'),
      });
    }
    const exported = JSON.parse(readFileSync(outPath, 'utf8')) as {
      profiles: Record<string, { accountSecret?: string; signupId?: string }>;
    };
    expect(exported.profiles['default']).toMatchObject({
      accountSecret: '<redacted>',
      signupId: SIGNUP_ID,
    });
  });

  it('config show reports no agent account for a key-only profile', async () => {
    const path = tmpConfigPath();
    const output = await run(showConfigCommand, [], ['--config', path, '--json']);
    const json = JSON.parse(output.trim()) as { agentAccount: unknown };
    expect(json.agentAccount).toEqual({
      signupId: null,
      secretStored: false,
      signupPending: false,
      file: null,
    });
    const human = await run(showConfigCommand, [], ['--config', path]);
    expect(human).toMatch(/Account secret\s+none/);
  });

  it('config set does not take the account fields (AS-70)', async () => {
    const path = tmpConfigPath();
    for (const key of ['accountSecret', 'signupId', 'signupPending']) {
      const { program, leafName } = wrapInProgram(setConfigCommand);
      await expect(
        runViaProgram(program, leafName, [key, SECRET], ['--config', path]),
        key
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(capture.stdout + capture.stderr).not.toContain(SECRET.slice(0, 4));
  });
});
