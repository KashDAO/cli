/**
 * Component tests for `kash withdraw`, `kash withdrawals` and
 * `kash deposits` (AM-51), with the SDK mocked at `buildClient`.
 *
 * Mutations (owed for the combined pass): parse the amount with
 * `Number`/`parseFloat` -> "converts decimal USDC to atomic units exactly";
 * drop the `!confirmed && !interactive` refusal -> "without --yes and no
 * terminal it is refused and nothing is quoted or sent"; skip the quote's
 * refusal check -> "a quote that names a refusal stops before the create";
 * generate the key inside the SDK call -> "a lost answer names the key to
 * repeat it with"; drop the `--min-amount` conversion -> "deposits --wait
 * converts --min-amount exactly".
 *
 * M-F7-1: stop on the quote's refusal or failure when `--idempotency-key` is
 * given -> "F7 a repeat sends once with its key, whatever the quote says".
 * M-F7-2: skip the confirmation on a repeat -> "F7 a repeat
 * still asks on a terminal, and sends nothing on no".
 *
 * apiCode: drop the cause from `withdrawalError` -> "keeps the API code"
 * cases. What a lost answer says is in `money-outcomes.test.ts`.
 */

import {
  KashConflictError,
  KashNetworkError,
  KashNotFoundError,
  KashTimeoutError,
} from '@kashdao/sdk';
import {
  DepositResourceSchema,
  WithdrawalQuoteSchema,
  WithdrawalResourceSchema,
} from '@kashdao/sdk/money';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { toCliError, type CliError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';

import { captureStreams, parseJsonStdout, runViaProgram, wrapInProgram } from './harness.js';

import type { Command } from 'commander';

vi.mock('../../src/utils/client.js', () => ({ buildClient: vi.fn() }));

const question = vi.fn<(prompt: string) => Promise<string>>();
vi.mock('node:readline/promises', () => ({
  default: { createInterface: vi.fn(() => ({ question, close: vi.fn() })) },
}));

const { buildClient } = await import('../../src/utils/client.js');
const { withdrawCommand } = await import('../../src/commands/withdraw.js');
const { withdrawalsCommand } = await import('../../src/commands/withdrawals/index.js');
const { depositsCommand } = await import('../../src/commands/deposits.js');
const buildClientMock = vi.mocked(buildClient);

const ADDRESS = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const WITHDRAWAL_ID = '11111111-2222-4333-8444-555555555555';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const QUOTE = {
  route: 'solana_transfer',
  amountAtomic: '12345678',
  maxNetworkFeeAtomic: '10000',
  maxBridgeCostAtomic: '0',
  minimumDeliveredAtomic: '12335678',
  availableAtomic: '50000000',
  dailyRemainingAtomic: '2500000000',
  networks: ['solana'],
  refusal: null,
};
const PENDING = {
  withdrawalId: WITHDRAWAL_ID,
  channel: 'user_api',
  apiKeyPrefix: 'kash_test_Ab12',
  amountAtomic: '12345678',
  deliveredAmountAtomic: null,
  minimumDeliveredAtomic: null,
  destination: { network: 'solana', address: ADDRESS },
  route: 'solana_transfer',
  status: 'pending',
  transactionHash: null,
  destinationTransactionHash: null,
  errorCode: null,
  errorMessage: null,
  createdAt: '2026-12-20T10:00:00.000Z',
  completedAt: null,
  failedAt: null,
};
const COMPLETED = {
  ...PENDING,
  status: 'completed',
  deliveredAmountAtomic: '12340000',
  transactionHash: '5h1QxQ5vN3w3pDrCYCMWgxqbRKZCMsPzVTJgUuEDmnA8',
  // On Solana the delivering transaction is the sending one.
  destinationTransactionHash: '5h1QxQ5vN3w3pDrCYCMWgxqbRKZCMsPzVTJgUuEDmnA8',
  completedAt: '2026-12-20T10:01:00.000Z',
};
const BASE_ADDRESS = '0x' + 'c'.repeat(40);
const BASE_TX = '0x' + 'b'.repeat(64);
/** Through the bridge: no measured delivery, the quote's guaranteed minimum instead. */
const BRIDGED_COMPLETED = {
  ...COMPLETED,
  destination: { network: 'base', address: BASE_ADDRESS },
  route: 'relay_bridge',
  deliveredAmountAtomic: null,
  minimumDeliveredAtomic: '12300000',
  destinationTransactionHash: BASE_TX,
};
const REFUNDED = {
  ...BRIDGED_COMPLETED,
  status: 'cancelled',
  destinationTransactionHash: null,
  errorCode: 'bridge_refunded',
  errorMessage: 'The bridge failed',
  completedAt: null,
  failedAt: '2026-12-20T10:05:00.000Z',
};
const DEPOSIT = {
  depositId: '22222222-3333-4444-8555-666666666666',
  chain: 'solana',
  signature: '5h1QxQ5vN3w3pDrCYCMWgxqbRKZCMsPzVTJgUuEDmnA8',
  senderAddress: ADDRESS,
  asset: 'USDC',
  amountAtomic: '25000000',
  blockTime: '2026-12-20T10:00:00.000Z',
  detectedAt: '2026-12-20T10:00:20.000Z',
};

type MoneyClient = {
  withdrawals: { quote: Mock; create: Mock; list: Mock; get: Mock; waitFor: Mock };
  deposits: { list: Mock; get: Mock; waitFor: Mock };
};

function moneyClient(): MoneyClient {
  const client: MoneyClient = {
    withdrawals: {
      quote: vi.fn().mockResolvedValue(QUOTE),
      create: vi.fn((_body: unknown, opts: { idempotencyKey: string }) =>
        Promise.resolve({
          withdrawal: PENDING,
          outcome: 'created',
          idempotentReplay: false,
          idempotencyKey: opts.idempotencyKey,
        })
      ),
      list: vi.fn(),
      get: vi.fn(),
      waitFor: vi.fn().mockResolvedValue(COMPLETED),
    },
    deposits: { list: vi.fn(), get: vi.fn(), waitFor: vi.fn() },
  };
  buildClientMock.mockResolvedValue({ client: client as never, config: {} as never });
  return client;
}

async function run(cmd: Command, argv: string[], globals: string[] = []): Promise<void> {
  const { program, leafName } = wrapInProgram(cmd);
  await runViaProgram(program, leafName, argv, globals);
}

async function runError(cmd: Command, argv: string[], globals: string[] = []): Promise<CliError> {
  try {
    await run(cmd, argv, globals);
  } catch (err) {
    return toCliError(err);
  }
  throw new Error('expected the command to fail');
}

let capture: { stdout: string; stderr: string };
let restore: () => void;
let originalIsTTY: boolean | undefined;

beforeEach(() => {
  ({ capture, restore } = captureStreams());
  configureOutput({ quiet: false, noColor: true });
  buildClientMock.mockReset();
  question.mockReset();
  originalIsTTY = process.stdin.isTTY;
});

afterEach(() => {
  restore();
  process.stdin.isTTY = originalIsTTY as boolean;
});

describe('the fixtures are shapes the API sends', () => {
  it.each([
    ['pending', PENDING],
    ['completed', COMPLETED],
    ['bridged', BRIDGED_COMPLETED],
    ['refunded', REFUNDED],
  ])('%s withdrawal parses as the SDK reads it', (_label, withdrawal) => {
    expect(WithdrawalResourceSchema.safeParse(withdrawal).success).toBe(true);
  });

  it('the quote and the deposit parse as the SDK reads them', () => {
    expect(WithdrawalQuoteSchema.safeParse(QUOTE).success).toBe(true);
    expect(DepositResourceSchema.safeParse(DEPOSIT).success).toBe(true);
  });
});

describe('kash withdraw', () => {
  it.each([
    ['12.345678', '12345678'],
    ['0.000001', '1'],
    ['25', '25000000'],
    ['0.1', '100000'],
    ['9007199254.740993', '9007199254740993'],
  ])('converts %s USDC to %s atomic units exactly', async (amount, atomic) => {
    const client = moneyClient();
    await run(withdrawCommand, [amount, '--to', ADDRESS, '--yes'], ['--json']);
    expect(client.withdrawals.quote).toHaveBeenCalledWith({
      amountAtomic: atomic,
      network: 'solana',
      address: ADDRESS,
    });
    expect(client.withdrawals.create.mock.calls[0]?.[0]).toEqual({
      amountAtomic: atomic,
      destination: { network: 'solana', address: ADDRESS },
    });
  });

  it.each([['1.2345678'], ['0'], ['0.000000'], ['1e3'], ['abc'], ['.5'], ['1,5']])(
    'refuses the amount %s before asking the API',
    async (amount) => {
      const client = moneyClient();
      const err = await runError(withdrawCommand, [amount, '--to', ADDRESS, '--yes'], ['--json']);
      expect(err.code).toBe('INVALID_INPUT');
      expect(client.withdrawals.quote).not.toHaveBeenCalled();
    }
  );

  it('without --yes and no terminal it is refused and nothing is quoted or sent', async () => {
    const client = moneyClient();
    process.stdin.isTTY = false;
    expect((await runError(withdrawCommand, ['5', '--to', ADDRESS])).code).toBe('INVALID_INPUT');
    process.stdin.isTTY = true;
    const json = await runError(withdrawCommand, ['5', '--to', ADDRESS], ['--json']);
    expect(json.code).toBe('INVALID_INPUT');
    expect(client.withdrawals.quote).not.toHaveBeenCalled();
    expect(client.withdrawals.create).not.toHaveBeenCalled();
  });

  it('on a terminal it shows the quote and asks; no sends nothing, yes withdraws', async () => {
    const client = moneyClient();
    process.stdin.isTTY = true;
    question.mockResolvedValueOnce('n');
    await run(withdrawCommand, ['12.345678', '--to', ADDRESS]);
    expect(capture.stdout).toContain('12.345678 USDC');
    expect(capture.stdout).toContain('12.335678 USDC');
    expect(client.withdrawals.create).not.toHaveBeenCalled();

    question.mockResolvedValueOnce('y');
    await run(withdrawCommand, ['12.345678', '--to', ADDRESS]);
    expect(client.withdrawals.create).toHaveBeenCalledTimes(1);
    expect(capture.stderr + capture.stdout).toContain(`Withdrawal ${WITHDRAWAL_ID} completed`);
  });

  it('creates with a generated Idempotency-Key, waits, and prints the key', async () => {
    const client = moneyClient();
    await run(withdrawCommand, ['12.345678', '--to', ADDRESS, '--yes'], ['--json']);
    const key = (client.withdrawals.create.mock.calls[0]?.[1] as { idempotencyKey: string })
      .idempotencyKey;
    expect(key).toMatch(UUID);
    expect(client.withdrawals.waitFor).toHaveBeenCalledWith(WITHDRAWAL_ID, expect.any(Object));
    expect(parseJsonStdout(capture)).toMatchObject({
      withdrawal: { status: 'completed' },
      outcome: 'created',
      idempotencyKey: key,
    });
  });

  it('sends --idempotency-key and --network, and --no-wait returns without waiting', async () => {
    const client = moneyClient();
    await run(
      withdrawCommand,
      ['5', '--to', '0xabc', '--network', 'base', '--yes', '--no-wait', '--idempotency-key', 'w-1'],
      ['--json']
    );
    expect(client.withdrawals.create).toHaveBeenCalledWith(
      { amountAtomic: '5000000', destination: { network: 'base', address: '0xabc' } },
      { idempotencyKey: 'w-1' }
    );
    expect(client.withdrawals.waitFor).not.toHaveBeenCalled();
    expect(parseJsonStdout(capture)).toMatchObject({ withdrawal: { status: 'pending' } });
  });

  // The quote now counts the first attempt's held debit and may refuse.
  const REFUSED = {
    ...QUOTE,
    refusal: { code: 'DAILY_LIMIT_EXCEEDED', detail: 'Over the 24 hour limit.' },
  };
  it.each([
    ['a refusal', () => Promise.resolve(REFUSED), { quote: REFUSED }],
    [
      'no answer in time',
      () => Promise.reject(new KashTimeoutError('Too slow.', { code: 'SDK_TIMEOUT' })),
      { quote: null, quoteUnavailable: 'TIMEOUT' },
    ],
  ])(
    'F7 a repeat sends once with its key, whatever the quote says: %s',
    async (_l, answer, says) => {
      const client = moneyClient();
      client.withdrawals.quote.mockImplementation(answer);
      client.withdrawals.create.mockResolvedValueOnce({
        withdrawal: PENDING,
        outcome: 'existing',
        idempotentReplay: true,
        idempotencyKey: 'w-lost',
      });
      await run(
        withdrawCommand,
        ['5', '--to', ADDRESS, '--yes', '--no-wait', '--idempotency-key', 'w-lost'],
        ['--json']
      );
      expect(client.withdrawals.create).toHaveBeenCalledTimes(1);
      expect(client.withdrawals.create).toHaveBeenCalledWith(
        { amountAtomic: '5000000', destination: { network: 'solana', address: ADDRESS } },
        { idempotencyKey: 'w-lost' }
      );
      expect(parseJsonStdout(capture)).toMatchObject({
        outcome: 'existing',
        idempotencyKey: 'w-lost',
        ...says,
        withdrawal: { withdrawalId: WITHDRAWAL_ID },
      });
    }
  );

  it('F7 a repeat still asks on a terminal, and sends nothing on no', async () => {
    const client = moneyClient();
    process.stdin.isTTY = true;
    question.mockResolvedValueOnce('n');
    await run(withdrawCommand, ['5', '--to', ADDRESS, '--idempotency-key', 'w-lost']);
    expect(capture.stdout).toContain('w-lost');
    expect(client.withdrawals.create).not.toHaveBeenCalled();
  });

  // RED before 2026-12-22: neither was shown.
  it('a first run with a key shows the fee and what arrives, or that there is no quote', async () => {
    const client = moneyClient();
    process.stdin.isTTY = true;
    question.mockResolvedValue('n');
    const argv = ['12.345678', '--to', ADDRESS, '--idempotency-key', 'w-new'];
    await run(withdrawCommand, argv);
    expect(capture.stdout).toContain('If this makes a new withdrawal');
    expect(capture.stdout).toMatch(/Fees at most +0\.010*\b/);
    expect(capture.stdout).toMatch(/Arrives at least +12\.335678 USDC/);

    client.withdrawals.quote.mockRejectedValue(
      new KashTimeoutError('Too slow.', { code: 'SDK_TIMEOUT' })
    );
    await run(withdrawCommand, argv);
    expect(capture.stdout).toContain('There is no quote (TIMEOUT)');
    expect(client.withdrawals.create).not.toHaveBeenCalled();
  });

  // Mutation: read a null bound as 0 in `renderRepeatQuote`.
  it.each([
    ['no figure at all', { maxNetworkFeeAtomic: null, maxBridgeCostAtomic: null }],
    ['no network fee', { maxNetworkFeeAtomic: null }],
    ['no bridge cost', { maxBridgeCostAtomic: null }],
  ])('a repeat whose quote has %s says the fees are not known, never 0', async (_l, bounds) => {
    const client = moneyClient();
    client.withdrawals.quote.mockResolvedValueOnce({
      ...QUOTE,
      ...bounds,
      minimumDeliveredAtomic: null,
      refusal: { code: 'WITHDRAWAL_BELOW_MINIMUM', detail: 'Withdraw more.' },
    });
    process.stdin.isTTY = true;
    question.mockResolvedValueOnce('n');
    await run(withdrawCommand, ['0.01', '--to', ADDRESS, '--idempotency-key', 'w-small']);
    expect(capture.stdout).toMatch(/Fees at most +not known\n/);
    expect(capture.stdout).toMatch(/Arrives at least +not known\n/);
    expect(capture.stdout).toContain('Kash would refuse a new withdrawal now: Withdraw more.');
  });

  it('a quote that names a refusal stops before the create', async () => {
    const client = moneyClient();
    client.withdrawals.quote.mockResolvedValueOnce({
      ...QUOTE,
      refusal: { code: 'INSUFFICIENT_BALANCE', detail: 'Not enough USDC.' },
    });
    const err = await runError(withdrawCommand, ['5', '--to', ADDRESS, '--yes'], ['--json']);
    expect(err.code).toBe('CONFLICT');
    expect(err.apiCode).toBe('INSUFFICIENT_BALANCE');
    expect(err.message).toContain('INSUFFICIENT_BALANCE');
    expect(err.suggestion).toContain('kash balance');
    expect(client.withdrawals.create).not.toHaveBeenCalled();
  });

  // Mutation: answer every code with UNKNOWN_REFUSAL_STATUS in `quoteRefusalError`.
  it('a quote refused for early access is FORBIDDEN, as the create would be, and not retried', async () => {
    const client = moneyClient();
    client.withdrawals.quote.mockResolvedValueOnce({
      ...QUOTE,
      refusal: {
        code: 'WITHDRAWAL_EARLY_ACCESS_REQUIRED',
        detail: 'Withdrawals to this network are not open to this account yet.',
      },
    });
    const err = await runError(withdrawCommand, ['5', '--to', ADDRESS, '--yes'], ['--json']);
    expect(err).toMatchObject({
      code: 'FORBIDDEN',
      apiCode: 'WITHDRAWAL_EARLY_ACCESS_REQUIRED',
      exitCode: 2,
      recoverable: false,
    });
    expect(err.suggestion).toContain('Do not retry the same request.');
    expect(err.docsUrl).toMatch(/\/WITHDRAWAL_EARLY_ACCESS_REQUIRED$/);
    expect(err.actions).toEqual([
      expect.objectContaining({ command: 'kash explain WITHDRAWAL_EARLY_ACCESS_REQUIRED' }),
    ]);
    expect(client.withdrawals.create).not.toHaveBeenCalled();
  });

  it('a create the API refuses keeps the API code', async () => {
    const client = moneyClient();
    client.withdrawals.create.mockRejectedValueOnce(
      new KashConflictError('Withdrawals are held.', { code: 'WITHDRAWALS_HELD', statusCode: 409 })
    );
    const err = await runError(withdrawCommand, ['5', '--to', ADDRESS, '--yes'], ['--json']);
    expect(err.code).toBe('CONFLICT');
    expect(err.apiCode).toBe('WITHDRAWALS_HELD');
  });

  it('a wait that fails on an API answer keeps the API code', async () => {
    const client = moneyClient();
    client.withdrawals.waitFor.mockRejectedValueOnce(
      new KashNotFoundError('Not found.', { code: 'RESOURCE_NOT_FOUND', statusCode: 404 })
    );
    const err = await runError(withdrawCommand, ['5', '--to', ADDRESS, '--yes'], ['--json']);
    expect(err.message).toContain(WITHDRAWAL_ID);
    expect(err.apiCode).toBe('RESOURCE_NOT_FOUND');
  });

  it('a lost answer names the key to repeat it with', async () => {
    const client = moneyClient();
    const lost = new KashNetworkError('socket hang up', { code: 'SDK_NETWORK' });
    lost.outcomeUnknown = true;
    client.withdrawals.create.mockRejectedValueOnce(lost);
    const err = await runError(withdrawCommand, ['5', '--to', ADDRESS, '--yes'], ['--json']);
    const key = (client.withdrawals.create.mock.calls[0]?.[1] as { idempotencyKey: string })
      .idempotencyKey;
    expect(err).toMatchObject({ code: 'OUTCOME_UNKNOWN', exitCode: 3, idempotencyKey: key });
    expect(err.suggestion).toContain(`--idempotency-key ${key}`);
  });

  it('a bridged withdrawal shows its delivering transaction and the guaranteed minimum', async () => {
    const client = moneyClient();
    client.withdrawals.waitFor.mockResolvedValueOnce(BRIDGED_COMPLETED);
    await run(withdrawCommand, ['12.345678', '--to', BASE_ADDRESS, '--network', 'base', '--yes']);
    const out = capture.stderr + capture.stdout;
    expect(out).toContain(`Delivered by ${BASE_TX}`);
    expect(out).toContain('Delivered at least 12.3');
  });

  it('a Solana withdrawal does not repeat its transaction as the delivering one', async () => {
    moneyClient();
    await run(withdrawCommand, ['12.345678', '--to', ADDRESS, '--yes']);
    expect(capture.stderr + capture.stdout).not.toContain('Delivered by');
  });

  it('a refunded withdrawal names its error code and says the USDC came back', async () => {
    const client = moneyClient();
    client.withdrawals.waitFor.mockResolvedValueOnce(REFUNDED);
    await run(withdrawCommand, ['12.345678', '--to', BASE_ADDRESS, '--network', 'base', '--yes']);
    const out = capture.stderr + capture.stdout;
    expect(out).toContain(
      `Withdrawal ${WITHDRAWAL_ID} cancelled (bridge_refunded): The bridge failed.`
    );
    expect(out).toContain("The USDC came back to the account's Solana wallet.");
  });

  it('a wait that times out says the withdrawal was made', async () => {
    const client = moneyClient();
    client.withdrawals.waitFor.mockRejectedValueOnce(
      new KashTimeoutError('timed out', { code: 'SDK_POLL_TIMEOUT' })
    );
    const err = await runError(withdrawCommand, ['5', '--to', ADDRESS, '--yes'], ['--json']);
    expect(err.message).toContain(WITHDRAWAL_ID);
    expect(err.suggestion).toContain('Do not send it again');
    expect(err).toMatchObject({ code: 'ACCEPTED_NOT_FINISHED', exitCode: 4 });
    // An SDK poll timeout is not an API answer.
    expect(err.apiCode).toBeUndefined();
  });
});

describe('kash withdrawals', () => {
  it('lists by default, passing status and limit', async () => {
    const client = moneyClient();
    client.withdrawals.list.mockResolvedValueOnce({
      data: [COMPLETED],
      pagination: { cursor: null, hasMore: false, limit: 5 },
    });
    await run(withdrawalsCommand, ['--status', 'completed', '--limit', '5'], ['--json']);
    expect(client.withdrawals.list).toHaveBeenCalledWith({ limit: 5, status: 'completed' });
    expect(parseJsonStdout(capture)).toMatchObject({ count: 1, data: [{ status: 'completed' }] });
  });

  it('gets one withdrawal', async () => {
    const client = moneyClient();
    client.withdrawals.get.mockResolvedValueOnce(COMPLETED);
    await run(withdrawalsCommand, ['get', WITHDRAWAL_ID]);
    expect(client.withdrawals.get).toHaveBeenCalledWith(WITHDRAWAL_ID);
    expect(capture.stdout).toContain('12.340000 USDC');
    expect(capture.stdout).toContain('key kash_test_Ab12');
  });
});

describe('kash deposits', () => {
  it('lists deposits, with --since in UTC', async () => {
    const client = moneyClient();
    client.deposits.list.mockResolvedValueOnce({
      data: [DEPOSIT],
      pagination: { cursor: null, hasMore: false, limit: 20 },
    });
    await run(depositsCommand, ['--since', '2026-12-20T11:00:00+01:00'], ['--json']);
    expect(client.deposits.list).toHaveBeenCalledWith({ since: '2026-12-20T10:00:00.000Z' });
    expect(parseJsonStdout(capture)).toMatchObject({ count: 1 });
  });

  it('deposits --wait converts --min-amount exactly and returns what arrived', async () => {
    const client = moneyClient();
    client.deposits.waitFor.mockResolvedValueOnce({ deposits: [DEPOSIT], totalAtomic: '25000000' });
    await run(depositsCommand, ['--wait', '--min-amount', '24.999999'], ['--json']);
    expect(client.deposits.waitFor).toHaveBeenCalledWith(
      expect.objectContaining({ minAmountAtomic: '24999999' })
    );
    expect(parseJsonStdout(capture)).toEqual({ deposits: [DEPOSIT], totalAtomic: '25000000' });
  });

  it('waits for any deposit by default, and refuses wait-only flags without --wait', async () => {
    const client = moneyClient();
    client.deposits.waitFor.mockResolvedValueOnce({ deposits: [DEPOSIT], totalAtomic: '25000000' });
    await run(depositsCommand, ['--wait'], ['--json']);
    expect(client.deposits.waitFor.mock.calls[0]?.[0]).toMatchObject({ minAmountAtomic: '1' });
    const err = await runError(depositsCommand, ['--min-amount', '5'], ['--json']);
    expect(err.code).toBe('INVALID_INPUT');
    expect((await runError(depositsCommand, ['--limit', '51'], ['--json'])).code).toBe(
      'INVALID_INPUT'
    );
  });
});
