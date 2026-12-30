/**
 * Component tests for `kash webhooks rotate-secret` and
 * `kash webhooks redeliver`.
 */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toCliError, type CliError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';
import {
  captureStreams,
  makeMockClient,
  parseJsonStdout,
  runViaProgram,
  wrapInProgram,
} from './harness.js';

vi.mock('../../src/utils/client.js', () => ({
  buildClient: vi.fn(),
}));

const { buildClient } = await import('../../src/utils/client.js');
const { redeliverCommand } = await import('../../src/commands/webhooks/redeliver.js');
const { rotateSecretCommand } = await import('../../src/commands/webhooks/rotate-secret.js');
const buildClientMock = vi.mocked(buildClient);

describe('kash webhooks rotate-secret', () => {
  let teardown: () => void;
  let capture: { stdout: string; stderr: string };

  beforeEach(() => {
    const c = captureStreams();
    teardown = c.restore;
    capture = c.capture;
    configureOutput({ quiet: false, noColor: true });
    buildClientMock.mockReset();
  });
  afterEach(() => teardown());

  const SECRET = 'whsec_topsecret';
  const TIMES = {
    rotatedAt: '2026-04-30T12:00:00.000Z',
    previousRetainedUntil: '2026-05-07T12:00:00.000Z',
  };
  let path: string;
  let client: ReturnType<typeof makeMockClient>;

  beforeEach(() => {
    path = join(mkdtempSync(join(tmpdir(), 'kash-cli-webhooks-test-')), 'config.json');
    client = makeMockClient();
    client.webhooks.rotateSecret.mockResolvedValue({ secret: SECRET, ...TIMES });
    const config = { profile: 'agent' };
    buildClientMock.mockResolvedValue({ client: client as never, config: config as never });
  });

  async function rotate(argv: string[] = [], globals: string[] = []): Promise<void> {
    const { program, leafName } = wrapInProgram(rotateSecretCommand);
    await runViaProgram(program, leafName, ['--yes', ...argv], ['--config', path, ...globals]);
  }

  it.each([
    ['human', []],
    ['--json', ['--json']],
  ])('%s: the new secret is saved in a 0600 file and not printed', async (_mode, globals) => {
    await rotate([], globals);
    const file = `${path}.keys/agent.webhook-secret`;
    expect(capture.stdout + capture.stderr).not.toContain(SECRET);
    expect(capture.stdout + capture.stderr).toContain(file);
    expect(readFileSync(file, 'utf8')).toBe(`${SECRET}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('--json names the file and the times', async () => {
    await rotate([], ['--json']);
    expect(parseJsonStdout(capture)).toEqual({
      ...TIMES,
      webhookSecretFile: `${path}.keys/agent.webhook-secret`,
    });
  });

  it('--out: an existing file is not overwritten, and nothing is rotated', async () => {
    const out = `${path}.mine`;
    writeFileSync(out, 'mine');
    await expect(rotate(['--out', out])).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(readFileSync(out, 'utf8')).toBe('mine');
    expect(client.webhooks.rotateSecret).not.toHaveBeenCalled();
  });

  it('a folder that cannot be made fails before anything is rotated', async () => {
    writeFileSync(`${path}.keys`, 'a file where the folder would go');
    await expect(rotate()).rejects.toMatchObject({ code: 'CONFIGURATION' });
    expect(client.webhooks.rotateSecret).not.toHaveBeenCalled();
  });

  it('a secret that cannot be saved is never shown, and the error says what still works', async () => {
    client.webhooks.rotateSecret.mockImplementationOnce(() => {
      rmSync(`${path}.keys/agent.webhook-secret`);
      return Promise.resolve({ secret: SECRET, ...TIMES });
    });
    const error = await rotate().catch((err: unknown) => toCliError(err));
    expect(error).toMatchObject({ code: 'CONFIGURATION' });
    const envelope = JSON.stringify((error as CliError).toEnvelope());
    expect(envelope).toContain('keeps working with its current secret');
    expect(capture.stdout + capture.stderr + envelope).not.toContain(SECRET);
  });

  it('a refused rotation leaves no file behind', async () => {
    client.webhooks.rotateSecret.mockRejectedValueOnce(new Error('refused'));
    await expect(rotate()).rejects.toBeDefined();
    expect(readdirSync(`${path}.keys`)).toEqual([]);
  });

  it('--show-secret prints it and saves nothing', async () => {
    await rotate(['--show-secret']);
    expect(capture.stdout).toContain(SECRET);
    capture.stdout = '';
    await rotate(['--show-secret'], ['--json']);
    expect(parseJsonStdout(capture)).toEqual({ secret: SECRET, ...TIMES });
    expect(existsSync(`${path}.keys`)).toBe(false);
  });
});

describe('kash webhooks redeliver', () => {
  let teardown: () => void;
  let capture: { stdout: string; stderr: string };

  beforeEach(() => {
    const c = captureStreams();
    teardown = c.restore;
    capture = c.capture;
    configureOutput({ quiet: false, noColor: true });
    buildClientMock.mockReset();
  });
  afterEach(() => teardown());

  it('forwards the eventId and prints the queued event', async () => {
    const client = makeMockClient();
    client.webhooks.redeliver.mockResolvedValue({
      id: '99999999-9999-9999-9999-999999999999',
      eventType: 'trade.completed',
      apiKeyId: '88888888-8888-8888-8888-888888888888',
      tradeRequestId: '77777777-7777-7777-7777-777777777777',
      emittedAt: '2026-04-30T12:00:00.000Z',
      lastDeliveredAt: null,
      deliveryAttempts: 1,
    });
    buildClientMock.mockResolvedValue({ client: client as never, config: {} as never });

    const { program, leafName } = wrapInProgram(redeliverCommand);
    await runViaProgram(program, leafName, ['99999999-9999-9999-9999-999999999999']);
    expect(client.webhooks.redeliver).toHaveBeenCalledWith('99999999-9999-9999-9999-999999999999');
    expect(capture.stdout).toContain('trade.completed');
  });

  // Pre-flight UUID shape check — saves an API round-trip on typos
  // and surfaces `INVALID_INPUT` instead of a confusing 404.
  it('rejects non-UUID event ids with INVALID_INPUT', async () => {
    const { program, leafName } = wrapInProgram(redeliverCommand);
    await expect(runViaProgram(program, leafName, ['not-a-uuid'])).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    // Look-alike but not a UUID (the tradeId of the trade resource,
    // perhaps — wrong field).
    await expect(runViaProgram(program, leafName, ['evt_9f0b'])).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    // Buildclient never reached.
    expect(buildClientMock).not.toHaveBeenCalled();
  });
});
