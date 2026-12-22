/**
 * AS-73: no command deletes or overwrites a stored agent account secret
 * without `--yes` or a yes at the terminal (`config reset`, `config
 * remove`, `config import`), in every mode, and the terminal's question
 * names the secret. A profile without an account behaves as before.
 *
 * Mutations (each run by hand: copy aside, mutate, red, restore):
 *   - `confirmSecretLoss` returns true at once -> the refusal tests here;
 *   - `config reset` skips the account check (`accounts = []`) -> reset;
 *   - `secretsLost` returns [] in `config import` -> import.
 */

import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toCliError, type CliError } from '../../src/errors.js';
import { agentAccountFile } from '../../src/utils/agent-account-store.js';
import { configureOutput } from '../../src/utils/output.js';

import {
  API_KEY,
  SECRET,
  SIGNUP_ID,
  readProfile,
  tmpConfigPath,
  writeProfile,
} from './agent-account-fixtures.js';
import { captureStreams, parseJsonStdout, runViaProgram, wrapInProgram } from './harness.js';

const question = vi.fn<(prompt: string) => Promise<string>>();
vi.mock('node:readline/promises', () => ({
  default: { createInterface: vi.fn(() => ({ question, close: vi.fn() })) },
}));

const { resetConfigCommand } = await import('../../src/commands/config/reset.js');
const { removeProfileCommand } = await import('../../src/commands/config/remove.js');
const { importConfigCommand } = await import('../../src/commands/config/import.js');
const { setCurrentProfile } = await import('../../src/utils/config-store.js');

type Leaf = typeof resetConfigCommand;

async function run(
  leaf: Leaf,
  path: string,
  argv: string[],
  globals: string[] = []
): Promise<void> {
  const { program, leafName } = wrapInProgram(leaf);
  await runViaProgram(program, leafName, argv, ['--config', path, ...globals]);
}

async function runError(
  leaf: Leaf,
  path: string,
  argv: string[],
  globals: string[] = []
): Promise<CliError> {
  try {
    await run(leaf, path, argv, globals);
  } catch (err) {
    return toCliError(err);
  }
  throw new Error('expected the command to fail');
}

/** A config with an agent account in "agent" and a key-only "default", active. */
function seed(): string {
  const path = tmpConfigPath();
  writeProfile(path, { signupId: SIGNUP_ID, accountSecret: SECRET, apiKey: API_KEY }, 'agent');
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      currentProfile: 'default',
      profiles: { default: {}, agent: { apiKey: API_KEY } },
    }),
    { mode: 0o600 }
  );
  return path;
}

const originalEnv = { ...process.env };

describe('AS-73: deleting or overwriting an account secret needs --yes', () => {
  let capture: { stdout: string; stderr: string };
  let restore: () => void;
  let originalIsTTY: boolean | undefined;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
    question.mockReset();
    originalIsTTY = process.stdin.isTTY;
    ({ capture, restore } = captureStreams());
    configureOutput({ quiet: false, noColor: true });
  });

  afterEach(() => {
    restore();
    process.stdin.isTTY = originalIsTTY as boolean;
    process.env = { ...originalEnv };
  });

  it('config reset is refused without --yes in --json, --quiet and with no terminal, deleting nothing', async () => {
    const path = seed();
    const account = agentAccountFile(path, 'agent');
    for (const [tty, globals] of [
      [false, []],
      [true, ['--json']],
      [true, ['--quiet']],
    ] as const) {
      process.stdin.isTTY = tty;
      const error = await runError(resetConfigCommand, path, [], [...globals]);
      expect(error.code).toBe('INVALID_INPUT');
      expect(error.message).toContain('agent account secret of profile "agent"');
      expect(error.suggestion).toContain(account);
      expect(existsSync(path) && existsSync(account)).toBe(true);
    }
    expect(question).not.toHaveBeenCalled();

    // --yes deletes both, and says which accounts went.
    process.stdin.isTTY = false;
    await run(resetConfigCommand, path, ['--yes'], ['--json']);
    expect(parseJsonStdout(capture)).toEqual({
      ok: true,
      deleted: path,
      deletedAccounts: ['agent'],
    });
    expect(existsSync(path) || existsSync(account)).toBe(false);
  });

  it('config reset at a terminal asks a question naming the secret; a "no" deletes nothing', async () => {
    const path = seed();
    process.stdin.isTTY = true;
    question.mockResolvedValueOnce('n');
    await run(resetConfigCommand, path, []);
    expect(question).toHaveBeenCalledTimes(1);
    expect(question.mock.calls[0]?.[0]).toContain('agent account secret');
    expect(question.mock.calls[0]?.[0]).toContain('cannot be recovered');
    expect(readProfile(path, 'agent').accountSecret).toBe(SECRET);

    question.mockResolvedValueOnce('y');
    await run(resetConfigCommand, path, []);
    expect(existsSync(agentAccountFile(path, 'agent'))).toBe(false);
  });

  it('config reset without an agent account keeps running unasked in --json (control)', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'kash-cli-guard-')), 'config.json');
    writeFileSync(path, JSON.stringify({ version: 1, profiles: { default: { apiKey: API_KEY } } }));
    process.stdin.isTTY = true;
    await run(resetConfigCommand, path, [], ['--json']);
    expect(existsSync(path)).toBe(false);
    expect(question).not.toHaveBeenCalled();
  });

  it('config remove of a profile holding a secret is refused without --yes; another profile is not', async () => {
    const path = seed();
    process.stdin.isTTY = false;
    const error = await runError(removeProfileCommand, path, ['agent'], ['--json']);
    expect(error.code).toBe('INVALID_INPUT');
    expect(readProfile(path, 'agent').accountSecret).toBe(SECRET);

    await run(removeProfileCommand, path, ['agent', '--yes'], ['--json']);
    expect(existsSync(agentAccountFile(path, 'agent'))).toBe(false);
    expect(readProfile(path, 'agent')).toEqual({});

    // Control: a profile with no account is removed as before.
    await setCurrentProfile('agent', { configPath: path });
    await run(removeProfileCommand, path, ['default'], ['--json']);
    expect(question).not.toHaveBeenCalled();
  });

  it('config import that would replace a stored secret is refused without --yes; the same secret is not', async () => {
    const path = seed();
    const bundle = join(mkdtempSync(join(tmpdir(), 'kash-cli-guard-')), 'bundle.json');
    writeFileSync(bundle, JSON.stringify({ version: 1, profiles: { agent: { apiKey: API_KEY } } }));
    process.stdin.isTTY = false;
    const error = await runError(importConfigCommand, path, [bundle], ['--json']);
    expect(error.code).toBe('INVALID_INPUT');
    expect(error.message).toContain('"agent"');
    expect(readProfile(path, 'agent').accountSecret).toBe(SECRET);

    // Control: a bundle carrying the same secret loses nothing and is imported.
    writeFileSync(
      bundle,
      JSON.stringify({
        version: 1,
        profiles: { agent: { apiKey: API_KEY, signupId: SIGNUP_ID, accountSecret: SECRET } },
      })
    );
    await run(importConfigCommand, path, [bundle], ['--json']);
    expect(readProfile(path, 'agent').accountSecret).toBe(SECRET);

    // --no-overwrite keeps the profile, so nothing is at risk either.
    writeFileSync(bundle, JSON.stringify({ version: 1, profiles: { agent: {} } }));
    await run(importConfigCommand, path, [bundle, '--no-overwrite'], ['--json']);
    expect(readProfile(path, 'agent').accountSecret).toBe(SECRET);

    // --yes replaces it.
    await run(importConfigCommand, path, [bundle, '--yes'], ['--json']);
    expect(readProfile(path, 'agent').accountSecret).toBeUndefined();
  });

  it('AS-80: config import prints no key and no secret, also for the profiles it kept', async () => {
    const path = seed();
    const bundle = join(mkdtempSync(join(tmpdir(), 'kash-cli-guard-')), 'bundle.json');
    writeFileSync(bundle, JSON.stringify({ version: 1, profiles: { other: {} } }));
    for (const argv of [[bundle, '--dry-run'], [bundle]]) {
      capture.stdout = '';
      await run(importConfigCommand, path, argv, ['--json']);
      const out = parseJsonStdout(capture) as { merged: { profiles: Record<string, unknown> } };
      expect(out.merged.profiles['agent']).toEqual({
        apiKey: '<redacted>',
        signupId: SIGNUP_ID,
        accountSecret: '<redacted>',
      });
      expect(capture.stdout).not.toContain(SECRET.slice(0, 8));
      expect(capture.stdout).not.toContain(API_KEY.slice(14));
    }
    expect(readProfile(path, 'agent').accountSecret).toBe(SECRET);
  });
});
