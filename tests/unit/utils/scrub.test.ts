/**
 * What the error boundary hides, and what it must leave exact.
 */

import { describe, expect, it } from 'vitest';

import { CliError, CliValidationError } from '../../../src/errors.js';
import { scrubError, scrubInput } from '../../../src/utils/scrub.js';

const KEY = `kash_live_${'k'.repeat(32)}`;
const WEBHOOK = `whsec_${'w'.repeat(43)}`;
const SECRET = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';

describe('scrubInput', () => {
  it.each([KEY, KEY.toUpperCase(), KEY.slice(0, 30), `${KEY}x`, WEBHOOK, SECRET])(
    'hides %s',
    (value) => {
      expect(scrubInput(`Got "${value}".`)).toBe('Got "[hidden]".');
    }
  );

  it.each([
    'Keys look like kash_live_* or kash_test_*, secrets like whsec_...',
    'Key kash_test_Ab12Cd is revoked.',
    '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin',
    '0b9d6f1e-2c3a-4b5d-8e7f-1a2b3c4d5e6f',
  ])('leaves %s', (text) => {
    expect(scrubInput(text)).toBe(text);
  });

  it.each([
    ["error: unknown option '--key=any=thing'", "error: unknown option '--key'"],
    [
      "error: unknown option '--nam=it's'\n(Did you mean --name?)",
      "error: unknown option '--nam'\n(Did you mean --name?)",
    ],
    [`error: unknown option '-k${SECRET}'`, "error: unknown option '-k'"],
    ["error: unknown option '--limi'", "error: unknown option '--limi'"],
  ])('cuts the value off %j', (text, expected) => {
    expect(scrubInput(text)).toBe(expected);
  });
});

describe('scrubError', () => {
  it('scrubs the message, the suggestion and every action, and keeps the rest', () => {
    const error = new CliValidationError(`Bad ${KEY}`, `Got ${SECRET}`, WEBHOOK);
    const scrubbed = scrubError(error);
    const envelope = JSON.stringify(scrubbed.toEnvelope());
    for (const value of [KEY, SECRET, WEBHOOK]) expect(envelope).not.toContain(value);
    expect(scrubbed).toMatchObject({
      code: error.code,
      exitCode: error.exitCode,
      recoverable: error.recoverable,
      docsUrl: error.docsUrl,
    });
  });

  it('leaves the command and the id that repeat a money request exact', () => {
    // An idempotency key may have the shape of an account secret.
    const command = `kash withdraw 5 --idempotency-key ${SECRET}`;
    const error = new CliError(`It was sent with Idempotency-Key ${SECRET}.`, {
      code: 'OUTCOME_UNKNOWN',
      suggestion: `Repeat it: ${command}`,
      idempotencyKey: SECRET,
      actionsOverride: [{ type: 'run_command', command, description: 'Repeat it.' }],
    });
    expect(scrubError(error).toEnvelope()).toEqual(error.toEnvelope());
  });
});
