/**
 * Fixtures of the agent account component tests (`signup`, `keys`,
 * `recover`, `account`): a stub of the SDK client the real `buildClient`
 * constructs, answers shaped as the SDK returns them, a temporary config
 * file, and the leak scan.
 *
 * The SDK's `KashClient` is replaced at the module boundary, so the real
 * config store and `buildClient` resolve the profile, the base URL and the
 * key exactly as the binary does; nothing reaches a network or `~/.kash`.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, vi, type Mock } from 'vitest';

import { agentAccountFile } from '../../src/utils/agent-account-store.js';

export const SIGNUP_ID = '0b9d6f1e-2c3a-4b5d-8e7f-1a2b3c4d5e6f';
export const KEY_ID = '5d1c2b3a-4e5f-4a6b-9c8d-7e6f5a4b3c2d';
export const OTHER_KEY_ID = '6e2d3c4b-5f6a-4b7c-8d9e-8f7a6b5c4d3e';
export const SECRET = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
/**
 * Fake keys of the real shape (`kash_test_` and 32 alphanumerics), built at
 * run time so no key-shaped literal sits in the source for a secret scanner.
 */
function fakeKey(seed: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const body = Array.from({ length: 32 }, (_, i) => alphabet[(seed + i * 7) % alphabet.length]);
  return `kash_test_${body.join('')}`;
}
export const API_KEY = fakeKey(1);
export const OTHER_API_KEY = fakeKey(30);
export const STAGING = 'https://api-staging.kash.bot/v1';
export const CREATED_AT = '2026-12-18T10:00:00.000Z';

export type MockAgentClient = {
  accounts: { signUp: Mock; issueKey: Mock; recover: Mock; revokeKey: Mock; rotateSecret: Mock };
  account: { get: Mock; keys: Mock; securityEvents: Mock; usage: Mock };
  apiKeys: { revokeSelf: Mock };
};

export function makeAgentClient(): MockAgentClient {
  return {
    accounts: {
      signUp: vi.fn(),
      issueKey: vi.fn(),
      recover: vi.fn(),
      revokeKey: vi.fn(),
      rotateSecret: vi.fn(),
    },
    account: { get: vi.fn(), keys: vi.fn(), securityEvents: vi.fn(), usage: vi.fn() },
    apiKeys: { revokeSelf: vi.fn() },
  };
}

/** An issued key, as `issueKey` returns it on a `201`. */
export function issued(key = API_KEY, id = KEY_ID): Record<string, unknown> {
  return {
    kind: 'issued',
    idempotencyKey: 'idem',
    key: {
      id,
      key,
      prefix: key.slice(0, 14),
      name: 'kash-cli',
      scopes: ['markets:read', 'trades:write'],
      tier: 'free',
      createdAt: CREATED_AT,
    },
  };
}

/** A replay (`200`): the key an earlier attempt issued, without the key itself. */
export function replayed(id = OTHER_KEY_ID): Record<string, unknown> {
  return {
    kind: 'replayed',
    idempotencyKey: 'idem',
    key: { id, prefix: 'kash_test_Q9r8', status: 'active', createdAt: CREATED_AT },
  };
}

/** A recovery that issued a key and revoked `revokedCount`. */
export function recovered(revokedCount: number, key = API_KEY): Record<string, unknown> {
  const result = issued(key) as { key: Record<string, unknown> };
  return { ...result, key: { ...result.key, revokedCount } };
}

export function tmpConfigPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'kash-cli-agent-test-')), 'config.json');
}

export type StoredProfile = {
  apiKey?: string;
  baseUrl?: string;
  signupId?: string;
  accountSecret?: string;
  signupPending?: {
    idempotencyKey: string;
    termsVersion: string;
    name?: string;
    retryTermsVersion?: string;
  };
  keyRequestPending?: {
    action: 'issue' | 'recover';
    idempotencyKey: string;
    name: string;
    scopes?: string[];
    webhookUrl?: string;
    createdAt?: string;
  };
  secretRotationPending?: {
    idempotencyKey: string;
    newAccountSecret: string;
    createdAt: string;
  };
};

const ACCOUNT_FIELDS = [
  'signupId',
  'accountSecret',
  'signupPending',
  'keyRequestPending',
  'secretRotationPending',
] as const;

/**
 * Write a profile as the CLI stores it: the config file's fields in the
 * config file, the agent account in its own file. A pending key request
 * without `createdAt` is stamped now.
 */
export function writeProfile(path: string, profile: StoredProfile, name = 'default'): void {
  const config: Record<string, unknown> = {};
  const account: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(profile)) {
    if ((ACCOUNT_FIELDS as readonly string[]).includes(field)) account[field] = value;
    else config[field] = value;
  }
  if (
    isRecord(account['keyRequestPending']) &&
    account['keyRequestPending']['createdAt'] === undefined
  ) {
    account['keyRequestPending'] = {
      ...account['keyRequestPending'],
      createdAt: new Date().toISOString(),
    };
  }
  writeFileSync(path, JSON.stringify({ version: 1, profiles: { [name]: config } }), {
    mode: 0o600,
  });
  if (Object.keys(account).length > 0) {
    const file = agentAccountFile(path, name);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ version: 1, ...account }), { mode: 0o600 });
  }
}

/** The config file's profile, as a CLI that predates agent accounts reads it. */
export function readConfigProfile(path: string, name = 'default'): Record<string, unknown> {
  const file = JSON.parse(readFileSync(path, 'utf8')) as {
    profiles: Record<string, Record<string, unknown>>;
  };
  return file.profiles[name] ?? {};
}

/**
 * The profile's agent account fields as its file holds them, or `{}` when it
 * has none. The file's `version` and `generation` are bookkeeping, not
 * account fields, and are left out.
 */
export function readAccountFile(path: string, name = 'default'): Record<string, unknown> {
  const file = agentAccountFile(path, name);
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(parsed).filter(([field]) => field !== 'version' && field !== 'generation')
  );
}

/** A profile with its agent account, merged from both files. */
export function readProfile(path: string, name = 'default'): StoredProfile {
  const config = existsSync(path) ? readConfigProfile(path, name) : {};
  return { ...config, ...readAccountFile(path, name) } as StoredProfile;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function fileMode(path: string): number {
  return statSync(path).mode & 0o777;
}

/**
 * Assert `output` holds no 4-character window of the secret and no part of
 * the key after its public prefix. A 4-character window catches a partial
 * redaction as well as the whole value.
 */
export function expectNoSecretOrKey(
  output: string,
  secret: string = SECRET,
  key: string = API_KEY
): void {
  expect(secret).toHaveLength(43);
  for (let i = 0; i + 4 <= secret.length; i += 1) {
    const window = secret.slice(i, i + 4);
    expect(output.includes(window), `a window of the secret ("${String(i)}") leaked`).toBe(false);
  }
  expect(output.includes(key), 'the key leaked').toBe(false);
  expect(output.includes(key.slice(14)), 'the private part of the key leaked').toBe(false);
}

/** The `Idempotency-Key` of a call's options argument. */
function idempotencyKeyOf(opts: unknown): string {
  const key = (opts as { idempotencyKey?: unknown } | undefined)?.idempotencyKey;
  if (typeof key !== 'string') throw new Error('the request carried no Idempotency-Key');
  return key;
}

/**
 * A stateful fake of the key routes, as the API answers them: a new
 * `Idempotency-Key` issues a key (recover first revokes every active one),
 * a repeated one replays the key it issued with its current status, and
 * revoke marks a key revoked. `crashAfterNext()` makes the next issue or
 * recovery commit and then lose its answer, as a crash before the CLI
 * stores the key does. `active()` is what the account still holds.
 */
export type KeyServer = {
  readonly crashAfterNext: () => void;
  readonly active: () => string[];
  /** Each request's key, with the profile's `keyRequestPending` key when it was sent. */
  readonly sent: { readonly key: string; readonly pendingOnDisk: string | undefined }[];
};

export function installKeyServer(client: MockAgentClient, configPath: string): KeyServer {
  const keys: { id: string; key: string; revoked: boolean }[] = [];
  const byIdempotencyKey = new Map<string, number>();
  const sent: { key: string; pendingOnDisk: string | undefined }[] = [];
  let crash = false;
  const answer = (opts: unknown, recover: boolean): Promise<Record<string, unknown>> => {
    const idempotencyKey = idempotencyKeyOf(opts);
    sent.push({
      key: idempotencyKey,
      pendingOnDisk: readProfile(configPath).keyRequestPending?.idempotencyKey,
    });
    const earlier = byIdempotencyKey.get(idempotencyKey);
    if (earlier !== undefined) {
      const first = keys[earlier];
      if (first === undefined) throw new Error('unreachable');
      return Promise.resolve({
        kind: 'replayed',
        idempotencyKey,
        key: {
          id: first.id,
          prefix: first.key.slice(0, 14),
          status: first.revoked ? 'revoked' : 'active',
          createdAt: CREATED_AT,
        },
      });
    }
    let revokedCount = 0;
    if (recover) {
      for (const key of keys) {
        if (!key.revoked) revokedCount += 1;
        key.revoked = true;
      }
    }
    const n = keys.length;
    const key = fakeKey(40 + n);
    const id = `7f3e4d5c-6a7b-4c8d-9e0f-${String(n).padStart(12, '0')}`;
    keys.push({ id, key, revoked: false });
    byIdempotencyKey.set(idempotencyKey, n);
    if (crash) {
      crash = false;
      return Promise.reject(new Error('the run crashed before the answer was read'));
    }
    const issuedKey = issued(key, id) as { key: Record<string, unknown> };
    return Promise.resolve({
      ...issuedKey,
      idempotencyKey,
      key: recover ? { ...issuedKey.key, revokedCount } : issuedKey.key,
    });
  };
  client.accounts.issueKey.mockImplementation((_id: string, _body: unknown, opts: unknown) =>
    answer(opts, false)
  );
  client.accounts.recover.mockImplementation((_id: string, _body: unknown, opts: unknown) =>
    answer(opts, true)
  );
  client.accounts.revokeKey.mockImplementation((_signup: string, keyId: string) => {
    const key = keys.find((candidate) => candidate.id === keyId);
    if (key !== undefined) key.revoked = true;
    return Promise.resolve(undefined);
  });
  return {
    crashAfterNext: () => {
      crash = true;
    },
    active: () => keys.filter((key) => !key.revoked).map((key) => key.key),
    sent,
  };
}
