/**
 * Component tests for `kash balance` (`GET /v1/balance`).
 *
 * Mutations:
 * - `balance.ts` printing `usdcAtomic` on the Available line -> "renders
 *   each amount on its own line" red.
 * - `balance.ts` printing the Deposits checked line only when
 *   `depositsCheckedAt` is a string -> "says deposits were not checked yet"
 *   red.
 * - `toCliError` mapping every 403 to `INSUFFICIENT_SCOPE` -> "a 403 that
 *   is not about scope" red.
 */

import { KashAuthorizationError } from '@kashdao/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CliErrorEnvelopeSchema } from '../../src/cli-schemas.js';
import { EXIT_CODES, type CliError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';

import {
  captureStreams,
  makeMockClient,
  parseJsonStdout,
  runViaProgram,
  wrapInProgram,
  type Capture,
} from './harness.js';

vi.mock('../../src/utils/client.js', () => ({
  buildClient: vi.fn(),
}));

const { buildClient } = await import('../../src/utils/client.js');
const { balanceCommand } = await import('../../src/commands/balance.js');
const buildClientMock = vi.mocked(buildClient);

const BALANCE = {
  usdcAtomic: '25000000',
  pendingWithdrawalsAtomic: '2500000',
  availableAtomic: '22500000',
  observedAt: '2026-12-21T10:00:00.000Z',
  depositsCheckedAt: '2026-12-21T09:59:30.000Z',
};

describe('kash balance', () => {
  let teardown: () => void;
  let capture: Capture;
  let client: ReturnType<typeof makeMockClient>;

  beforeEach(() => {
    const c = captureStreams();
    teardown = c.restore;
    capture = c.capture;
    configureOutput({ quiet: false, noColor: true });
    buildClientMock.mockReset();
    client = makeMockClient();
    buildClientMock.mockResolvedValue({ client: client as never, config: {} as never });
  });
  afterEach(() => teardown());

  async function run(globalArgv: readonly string[] = []): Promise<void> {
    const { program, leafName } = wrapInProgram(balanceCommand);
    await runViaProgram(program, leafName, [], globalArgv);
  }

  it('renders each amount on its own line, exactly', async () => {
    client.balance.get.mockResolvedValue(BALANCE);
    await run();

    const lines = capture.stdout.split('\n');
    const line = (label: string): string | undefined => lines.find((l) => l.includes(label));
    expect(line('Available')).toContain('22.500000 USDC');
    expect(line('On chain')).toContain('25.000000 USDC');
    expect(line('Pending withdrawals')).toContain('2.500000 USDC');
    expect(line('Deposits checked')).toBeDefined();
    expect(line('Deposits checked')).not.toContain('not yet');
    expect(client.balance.get).toHaveBeenCalledWith({});
  });

  it('says deposits were not checked yet when depositsCheckedAt is null', async () => {
    client.balance.get.mockResolvedValue({ ...BALANCE, depositsCheckedAt: null });
    await run();

    expect(capture.stdout).toMatch(/Deposits checked\s+\(not yet\)/);
  });

  it('omits the deposits line when the API sends no depositsCheckedAt (a partner key)', async () => {
    const { depositsCheckedAt: _omitted, ...partnerRead } = BALANCE;
    client.balance.get.mockResolvedValue(partnerRead);
    await run();

    // Positive control: the rest of the read is there.
    expect(capture.stdout).toContain('Available');
    expect(capture.stdout).not.toContain('Deposits checked');
  });

  it('prints the BalanceResource as it came in --json mode, a null depositsCheckedAt included', async () => {
    client.balance.get.mockResolvedValue({ ...BALANCE, depositsCheckedAt: null });
    await run(['--json']);

    expect(parseJsonStdout(capture)).toEqual({ ...BALANCE, depositsCheckedAt: null });
  });

  it('maps a 403 for a missing scope to INSUFFICIENT_SCOPE with the API code', async () => {
    client.balance.get.mockRejectedValue(
      new KashAuthorizationError('Missing scope portfolio:read', {
        code: 'INSUFFICIENT_SCOPE',
        statusCode: 403,
        requestId: 'req_scope',
      })
    );

    const err = (await run(['--json']).catch((e: unknown) => e)) as CliError;
    expect(err.code).toBe('INSUFFICIENT_SCOPE');
    expect(err.exitCode).toBe(EXIT_CODES.AUTH);
    const envelope = err.toEnvelope();
    expect(CliErrorEnvelopeSchema.parse(envelope).error).toMatchObject({
      code: 'INSUFFICIENT_SCOPE',
      apiCode: 'INSUFFICIENT_SCOPE',
      requestId: 'req_scope',
    });
  });

  it('maps a 403 that is not about scope (LOCATION_REFUSED) to FORBIDDEN', async () => {
    // The web application firewall's answer: no requestId.
    client.balance.get.mockRejectedValue(
      new KashAuthorizationError('Kash is not available from this location.', {
        code: 'LOCATION_REFUSED',
        statusCode: 403,
      })
    );

    const err = (await run(['--json']).catch((e: unknown) => e)) as CliError;
    const envelope = CliErrorEnvelopeSchema.parse(err.toEnvelope());
    expect(envelope.error).toMatchObject({
      code: 'FORBIDDEN',
      apiCode: 'LOCATION_REFUSED',
      recoverable: false,
    });
    expect(envelope.error.requestId).toBeUndefined();
    expect(envelope.error.suggestion).not.toContain('scope this command needs');
    expect(err.exitCode).toBe(EXIT_CODES.AUTH);
  });

  it('sends the --account a partner key names', async () => {
    client.balance.get.mockResolvedValue(BALANCE);
    const account = '3f2b8c1e-5d4a-4f6b-9c8d-7e6f5a4b3c2d';
    await run(['--json', '--account', account]);

    expect(client.balance.get).toHaveBeenCalledWith({ account });
  });
});
