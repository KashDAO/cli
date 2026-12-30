/**
 * `--webhook-url` on `kash keys create` and `kash recover`, and
 * `withdrawals:write` in `--scopes` (AM-51): the URL reaches the request,
 * the pending key request records it so a resume repeats the same body, and
 * the signing secret the API returns once is saved, or printed when asked.
 *
 * Mutations (owed for the combined pass): drop `webhookUrl` from
 * `keyRequestBody` -> "keys create sends the webhook URL and, with
 * --show-key, prints its secret once"; drop the `webhookUrl` comparison in `resumableKey` -> "a
 * pending request with another webhook URL is refused"; restore a scope cap
 * of 8 -> "every user scope at once, withdrawals:write among them".
 */

import { readFileSync, writeFileSync } from 'node:fs';

import { ACCOUNT_KEY_SCOPES } from '@kashdao/sdk/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toCliError, type CliError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';

import {
  API_KEY,
  SECRET,
  SIGNUP_ID,
  STAGING,
  fileMode,
  issued,
  makeAgentClient,
  readProfile,
  recovered,
  tmpConfigPath,
  writeProfile,
  type MockAgentClient,
} from './agent-account-fixtures.js';
import { captureStreams, parseJsonStdout, runViaProgram, wrapInProgram } from './harness.js';

import type { Command } from 'commander';

let mockClient: MockAgentClient;

vi.mock('@kashdao/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kashdao/sdk')>();
  return {
    ...actual,
    KashClient: vi.fn(function () {
      return mockClient;
    }),
  };
});

const { createKeyCommand } = await import('../../src/commands/keys/create.js');
const { recoverCommand } = await import('../../src/commands/recover.js');

const HOOK = 'https://agent.example.com/kash-hooks';
const WEBHOOK_SECRET = `whsec_${'Q'.repeat(43)}`;
const originalEnv = { ...process.env };

function withWebhookSecret(result: Record<string, unknown>): Record<string, unknown> {
  const key = result['key'] as Record<string, unknown>;
  return { ...result, key: { ...key, webhookSecret: WEBHOOK_SECRET } };
}

async function run(
  cmd: Command,
  path: string,
  argv: string[],
  globals: string[] = []
): Promise<void> {
  const { program, leafName } = wrapInProgram(cmd);
  await runViaProgram(program, leafName, argv, ['--config', path, ...globals]);
}

async function runError(cmd: Command, path: string, argv: string[]): Promise<CliError> {
  try {
    await run(cmd, path, argv, ['--json']);
  } catch (err) {
    return toCliError(err);
  }
  throw new Error('expected the command to fail');
}

describe('--webhook-url and withdrawals:write', () => {
  let capture: { stdout: string; stderr: string };
  let restore: () => void;
  let path: string;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_PROFILE', 'KASH_CONFIG']) {
      delete process.env[name];
    }
    mockClient = makeAgentClient();
    ({ capture, restore } = captureStreams());
    configureOutput({ quiet: false, noColor: true });
    path = tmpConfigPath();
    writeProfile(path, {
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupId: SIGNUP_ID,
      apiKey: API_KEY,
    });
  });

  afterEach(() => {
    restore();
    process.env = { ...originalEnv };
  });

  it('keys create sends the webhook URL and, with --show-key, prints its secret once', async () => {
    mockClient.accounts.issueKey.mockResolvedValueOnce(withWebhookSecret(issued()));

    await run(createKeyCommand, path, ['--name', 'listener', '--webhook-url', HOOK, '--show-key']);

    expect(mockClient.accounts.issueKey.mock.calls[0]?.[1]).toEqual({
      accountSecret: SECRET,
      name: 'listener',
      webhookUrl: HOOK,
    });
    const shown = capture.stdout + capture.stderr;
    expect(shown.split(WEBHOOK_SECRET)).toHaveLength(2);
  });

  it('recover sends the webhook URL and, with --show-secret, returns the secret in --json', async () => {
    mockClient.accounts.recover.mockResolvedValueOnce(withWebhookSecret(recovered(1)));

    const argv = ['--name', 'r', '--webhook-url', HOOK, '--yes', '--show-secret'];
    await run(recoverCommand, path, argv, ['--json']);

    expect(mockClient.accounts.recover.mock.calls[0]?.[1]).toMatchObject({ webhookUrl: HOOK });
    expect(parseJsonStdout(capture)).toMatchObject({ webhookSecret: WEBHOOK_SECRET });
  });

  it.each([
    ['human', []],
    ['--json', ['--json']],
  ])('recover, %s: the secret is saved in a 0600 file and not printed', async (_mode, globals) => {
    mockClient.accounts.recover.mockResolvedValueOnce(withWebhookSecret(recovered(1)));

    await run(recoverCommand, path, ['--name', 'r', '--webhook-url', HOOK, '--yes'], globals);

    const file = `${path}.keys/default-r.webhook-secret`;
    expect(capture.stdout + capture.stderr).not.toContain(WEBHOOK_SECRET);
    expect(capture.stdout + capture.stderr).toContain(file);
    expect(readFileSync(file, 'utf8')).toBe(`${WEBHOOK_SECRET}\n`);
    expect(fileMode(file)).toBe(0o600);
  });

  it('recover revokes nothing when the secret has nowhere to go', async () => {
    writeFileSync(`${path}.keys`, 'a file where the folder would go');
    const argv = ['--name', 'r', '--webhook-url', HOOK, '--yes'];
    const err = await runError(recoverCommand, path, argv);
    expect(err.code).toBe('CONFIGURATION');
    expect(mockClient.accounts.recover).not.toHaveBeenCalled();
  });

  it('the pending request records the URL while the request is in flight', async () => {
    let pending: unknown;
    mockClient.accounts.issueKey.mockImplementationOnce(() => {
      pending = readProfile(path).keyRequestPending;
      return Promise.resolve(issued());
    });

    await run(createKeyCommand, path, ['--name', 'listener', '--webhook-url', HOOK], ['--json']);

    expect(pending).toMatchObject({ action: 'issue', name: 'listener', webhookUrl: HOOK });
  });

  it('a pending request with another webhook URL is refused, sending nothing', async () => {
    writeProfile(path, {
      accountSecret: SECRET,
      baseUrl: STAGING,
      signupId: SIGNUP_ID,
      apiKey: API_KEY,
      keyRequestPending: {
        action: 'issue',
        idempotencyKey: 'issue-1',
        name: 'listener',
        webhookUrl: 'https://other.example.com/hooks',
      },
    });

    const err = await runError(createKeyCommand, path, [
      '--name',
      'listener',
      '--webhook-url',
      HOOK,
    ]);

    expect(err.code).toBe('INVALID_INPUT');
    expect(err.suggestion).toContain('--webhook-url https://other.example.com/hooks');
    expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
  });

  it('refuses a URL that is not absolute, sending nothing', async () => {
    const err = await runError(createKeyCommand, path, ['--name', 'x', '--webhook-url', '/hooks']);
    expect(err.code).toBe('INVALID_INPUT');
    expect(mockClient.accounts.issueKey).not.toHaveBeenCalled();
  });

  it('every user scope at once, withdrawals:write among them, is accepted; one more is refused', async () => {
    expect(ACCOUNT_KEY_SCOPES).toContain('withdrawals:write');
    // 9 in SDK 0.7.0, more since: the limit is the SDK's own list.
    expect(ACCOUNT_KEY_SCOPES.length).toBeGreaterThanOrEqual(9);
    mockClient.accounts.issueKey.mockResolvedValueOnce(issued());
    await run(
      createKeyCommand,
      path,
      ['--name', 'all', '--scopes', ACCOUNT_KEY_SCOPES.join(',')],
      ['--json']
    );
    expect(mockClient.accounts.issueKey.mock.calls[0]?.[1]).toMatchObject({
      scopes: [...ACCOUNT_KEY_SCOPES],
    });

    const tooMany = [...ACCOUNT_KEY_SCOPES, 'extra:scope'].join(',');
    const err = await runError(createKeyCommand, path, ['--name', 'all', '--scopes', tooMany]);
    expect(err.code).toBe('INVALID_INPUT');
  });
});
