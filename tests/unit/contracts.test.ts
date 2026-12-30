/**
 * Contract regression tests.
 *
 * These tests are gatekeepers for the SemVer-stable contracts the CLI
 * exposes — the error envelope, the version manifest, the config
 * envelope, and the command tree. They fail loudly when the runtime
 * shape drifts from the published Zod schemas, so a contract change
 * always requires a deliberate update to both the schema and the
 * tests.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CliConfigEnvelopeSchema,
  CliErrorEnvelopeSchema,
  VersionManifestSchema,
} from '../../src/cli-schemas.js';
import { showConfigCommand } from '../../src/commands/config/show.js';
import { describeCommand, type CliDocsCommand } from '../../src/commands/docs.js';
import { buildVersionManifest } from '../../src/commands/version.js';
import { ERROR_CATALOG, ERROR_CODES } from '../../src/error-catalog.js';
import { CliError, CliValidationError } from '../../src/errors.js';
import { configureOutput } from '../../src/utils/output.js';
import {
  captureStreams,
  parseJsonStdout,
  runViaProgram,
  wrapInProgram,
  type Capture,
} from '../component/harness.js';

/**
 * Strict assertion helper: validates that `value` matches the schema
 * AND that the parsed result equals the input (no silent field drop).
 *
 * `safeParse({}).success === true` would pass for a permissive
 * `z.unknown()` schema; pinning the parsed value catches that
 * regression. Use this everywhere the contract is the *exact* shape.
 */
function assertSchemaMatch<T>(
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T } },
  value: T
): void {
  const result = schema.safeParse(value);
  expect(result.success).toBe(true);
  expect(result.data).toEqual(value);
}

describe('contract: CliErrorEnvelope', () => {
  it('a baseline CliError serialises to a value matching the published schema', () => {
    const err = new CliError('boom', { code: 'NOT_FOUND' });
    assertSchemaMatch(CliErrorEnvelopeSchema, err.toEnvelope());
  });

  it('a CliError with every optional field set still validates', () => {
    const err = new CliError('rate limited', {
      code: 'RATE_LIMITED',
      suggestion: 'wait',
      retryAfterMs: 30_000,
      docsUrl: 'https://docs.kash.bot/developer-docs/rest-api/rate-limits',
      requestId: 'req_abc',
      apiCode: 'RATE_LIMIT_EXCEEDED',
      actions: [
        {
          type: 'wait_and_retry',
          delayMs: 30_000,
          description: 'Wait 30s.',
        },
      ],
    });
    assertSchemaMatch(CliErrorEnvelopeSchema, err.toEnvelope());
  });

  it('an envelope mapped from an API answer carries its apiCode and validates', () => {
    const err = new CliError('held', { code: 'CONFLICT', apiCode: 'WITHDRAWALS_HELD' });
    const envelope = err.toEnvelope();
    assertSchemaMatch(CliErrorEnvelopeSchema, envelope);
    expect(CliErrorEnvelopeSchema.parse(envelope).error.apiCode).toBe('WITHDRAWALS_HELD');
  });

  it('CliValidationError envelopes also match the schema', () => {
    const err = new CliValidationError('bad amount', 'try a positive number', 'amount');
    assertSchemaMatch(CliErrorEnvelopeSchema, err.toEnvelope());
  });
});

describe('contract: VersionManifest', () => {
  it('buildVersionManifest matches the published schema', () => {
    assertSchemaMatch(VersionManifestSchema, buildVersionManifest());
  });
});

describe('contract: CliConfigEnvelope', () => {
  it('a typical config envelope matches the published schema', () => {
    // Hand-rolled to match what `kash config show --json` and
    // `kash auth status --json` actually emit. The component tests
    // exercise the real commands; this test pins the shape itself.
    const envelope = {
      profile: 'default',
      authenticated: true,
      apiKey: 'kash_liv...abcd',
      baseUrl: 'https://api.kash.bot/v1',
      apiVersion: '2026-08-19',
      agentAccount: { signupId: null, secretStored: false, signupPending: false, file: null },
      sources: {
        apiKey: 'file' as const,
        baseUrl: 'default' as const,
        apiVersion: 'default' as const,
        profile: 'default' as const,
      },
    };
    assertSchemaMatch(CliConfigEnvelopeSchema, envelope);
  });

  it('carries none of the fields retired in 0.3.0', () => {
    const shape = CliConfigEnvelopeSchema.shape;
    // Positive control: a field the envelope does carry.
    expect(shape).toHaveProperty('apiVersion');
    for (const retired of [
      'defaultChain',
      'rpcUrl',
      'smartAccount',
      'bundlerUrl',
      'bundlerProvider',
      'signerKeyRef',
      'customChain',
    ]) {
      expect(shape).not.toHaveProperty(retired);
      expect(CliConfigEnvelopeSchema.shape.sources.shape).not.toHaveProperty(retired);
    }
  });

  it('apiKey may be null when unauthenticated', () => {
    const envelope = {
      profile: 'default',
      authenticated: false,
      apiKey: null,
      baseUrl: 'https://api.kash.bot/v1',
      apiVersion: '2026-08-19',
      agentAccount: { signupId: null, secretStored: false, signupPending: false, file: null },
      sources: {
        apiKey: 'unset' as const,
        baseUrl: 'default' as const,
        apiVersion: 'default' as const,
        profile: 'default' as const,
      },
    };
    assertSchemaMatch(CliConfigEnvelopeSchema, envelope);
  });
});

describe('contract: CliConfigEnvelope from the real command', () => {
  const originalEnv = { ...process.env };
  let capture: Capture;
  let restore: () => void;

  beforeEach(() => {
    for (const name of ['KASH_API_KEY', 'KASH_BASE_URL', 'KASH_API_VERSION', 'KASH_PROFILE']) {
      delete process.env[name];
    }
    ({ capture, restore } = captureStreams());
    configureOutput({ quiet: false, noColor: true });
  });
  afterEach(() => {
    restore();
    process.env = { ...originalEnv };
  });

  it('config show --json with a kash_test_ key validates against CliConfigEnvelopeSchema', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'kash-cli-contract-')), 'config.json');
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        profiles: { default: { apiKey: 'kash_test_contractcontract1' } },
      })
    );
    const { program, leafName } = wrapInProgram(showConfigCommand);
    await runViaProgram(program, leafName, [], ['--config', path, '--json']);

    const envelope = parseJsonStdout(capture) as { sources: { baseUrl: string } };
    // The case this pins: a kash_test_ key routes to staging by inference.
    expect(envelope.sources.baseUrl).toBe('inferred');
    assertSchemaMatch(CliConfigEnvelopeSchema, envelope as never);
  });
});

describe('contract: ERROR_CATALOG ⊆ codes producible by toCliError', () => {
  it('every catalog code appears in the runtime registry (no orphan entries)', () => {
    // Sanity: ERROR_CODES should be derived from ERROR_CATALOG and
    // therefore identical. Pinning this prevents accidental
    // duplicate entries (which would silently shadow each other in
    // the Map).
    expect(ERROR_CODES.size).toBe(ERROR_CATALOG.length);
    for (const entry of ERROR_CATALOG) {
      expect(ERROR_CODES.has(entry.code)).toBe(true);
    }
  });

  it('every catalog action validates against CliErrorAction discriminated union', async () => {
    // If anyone adds an entry with a typo'd `type`, the union would
    // reject it. Catches drift as the catalog grows.
    const { CliErrorActionSchema } = await import('../../src/cli-schemas.js');
    for (const entry of ERROR_CATALOG) {
      for (const action of entry.actions) {
        const result = CliErrorActionSchema.safeParse(action);
        expect(result.success).toBe(true);
      }
    }
  });

  it('every run_command action with <placeholder> tokens carries template:true', () => {
    // Agents that auto-execute `run_command` actions look at
    // `template`. A literal `<id>` reaching the shell would fail.
    // This contract test ensures the catalog never re-introduces a
    // templated command without the flag.
    const PLACEHOLDER_RE = /<[^>]+>/;
    for (const entry of ERROR_CATALOG) {
      for (const action of entry.actions) {
        if (action.type !== 'run_command') continue;
        const looksTemplated = PLACEHOLDER_RE.test(action.command);
        if (looksTemplated) {
          expect(
            action.template,
            `${entry.code}: command "${action.command}" looks templated but template flag is missing`
          ).toBe(true);
        } else {
          // Concrete commands must NOT carry the flag — otherwise
          // agents skip safe-to-run actions thinking they need
          // substitution.
          expect(
            action.template ?? false,
            `${entry.code}: command "${action.command}" is concrete but template flag is set`
          ).toBe(false);
        }
      }
    }
  });
});

/**
 * AS-70: the account secret is taken by no flag, argument or
 * environment variable, only from the profile file. The walk is the tree
 * `kash docs --json` emits, over every top-level command module under
 * `src/commands/` plus the global options `src/index.ts` declares.
 *
 * The one credential named "secret" a command may take is a webhook signing
 * secret, and only under `kash webhooks` (`replay` and `verify` read it from
 * `--secret`, `--secret-file`, `--secret-env` or `KASH_WEBHOOK_SECRET`).
 *
 * Mutation: add `.option('--account-secret <secret>')` to
 * `src/commands/signup.ts` -> this test red.
 */
describe('contract: no option of any command takes the account secret (AS-70)', () => {
  const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');

  async function fullTree(): Promise<CliDocsCommand> {
    const program = new Command('kash');
    const commandsDir = join(srcDir, 'commands');
    for (const entry of readdirSync(commandsDir, { withFileTypes: true })) {
      const file = entry.isDirectory()
        ? join(commandsDir, entry.name, 'index.ts')
        : entry.name.endsWith('.ts')
          ? join(commandsDir, entry.name)
          : undefined;
      if (file === undefined || !existsSync(file)) continue;
      const module = (await import(file)) as Record<string, unknown>;
      for (const value of Object.values(module)) {
        if (value instanceof Command) program.addCommand(value);
      }
    }
    return describeCommand(program);
  }

  function walk(node: CliDocsCommand, out: string[]): string[] {
    for (const option of node.options) out.push(`${node.fullName} ${option.flags}`);
    for (const argument of node.arguments) out.push(`${node.fullName} <${argument.name}>`);
    for (const child of node.subcommands) walk(child, out);
    return out;
  }

  it('no option of any command takes the account secret', async () => {
    const tree = await fullTree();
    const index = readFileSync(join(srcDir, 'index.ts'), 'utf8');
    const globals = [...index.matchAll(/\.option\(\s*'([^']+)'/g)].map((m) => `kash ${m[1]!}`);
    const surface = [...walk(tree, []), ...globals];

    // Controls: the walk reaches the agent commands, a flag that names
    // secrets, and the global options.
    const names = tree.subcommands.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(['signup', 'keys', 'recover', 'account', 'config'])
    );
    expect(surface).toContain('kash signup --accept-terms <YYYY-MM-DD>');
    expect(surface).toContain('kash config export --include-secrets');
    expect(globals).toContain('kash --base-url <url>');
    expect(surface.length).toBeGreaterThan(50);

    // Control: the webhook signing secret flags are seen, and are the exception.
    expect(surface).toContain('kash webhooks verify --secret <value>');
    const offenders = surface.filter(
      (flag) =>
        /secret/i.test(flag) &&
        !flag.startsWith('kash webhooks ') &&
        // Switches, which take no value: what the command prints, not what it reads.
        !/ --(include-secrets|show-secret)$/.test(flag)
    );
    expect(offenders).toEqual([]);
  });

  it('no source reads the account secret from the environment', () => {
    const offenders: string[] = [];
    const visit = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) visit(path);
        else if (entry.name.endsWith('.ts')) {
          const text = readFileSync(path, 'utf8');
          for (const m of text.matchAll(
            /process\.env\[\s*['"`]([A-Z_]*SECRET[A-Z_]*)['"`]\s*\]/g
          )) {
            if (m[1] !== 'KASH_WEBHOOK_SECRET') offenders.push(`${path}: ${m[1]!}`);
          }
        }
      }
    };
    visit(srcDir);
    // Control: the scan reads the source that reads KASH_API_KEY.
    expect(readFileSync(join(srcDir, 'utils/config-store.ts'), 'utf8')).toMatch(
      /process\.env\['KASH_API_KEY'\]/
    );
    expect(offenders).toEqual([]);
  });
});
