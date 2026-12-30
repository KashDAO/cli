/**
 * The shell blocks that docs.kash.bot published for 0.5.0 make a payout key
 * with `kash keys create --json --quiet > FILE` and then read `.key` from
 * FILE. This version puts no key there. Run as they stand, the blocks must
 * stop before a withdrawal and lose nothing. With the replacement reader from
 * the release notes they must withdraw with the new key, whichever version
 * wrote FILE.
 *
 * Scenarios: docs/delivery/2026-12-22-cli-0.6.0-secrets-scenarios.md.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { kashAt, type Run } from '../support/run-kash.js';
import { NEW_KEY, NEW_KEY_ID, NEW_WEBHOOK_SECRET, StubApi } from '../support/stub-api.js';

import { API_KEY, SECRET, SIGNUP_ID, writeProfile } from './agent-account-fixtures.js';

const ADDRESS = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

// KashDAO/docs at df5c1a8314, with only `<profile>` and `<address>` filled in.
const SKILL_CREATE = `
PROFILE="default"
unset KASH_API_KEY KASH_BASE_URL
KEY_FILE="$HOME/.kash-agents/$PROFILE/payout-key.json"
[ -s "$KEY_FILE" ] || (
  umask 077
  mkdir -p "$HOME/.kash-agents/$PROFILE"
  if kash keys create --name payouts --scopes portfolio:read,withdrawals:write --profile "$PROFILE" --json --quiet > "$KEY_FILE.new"
  then mv "$KEY_FILE.new" "$KEY_FILE"
  else jq .error "$KEY_FILE.new"; exit 1; fi
)
`;
const SKILL_QUOTE = `
PROFILE="default"
KEY_FILE="$HOME/.kash-agents/$PROFILE/payout-key.json"
PAYOUT_KEY="$(jq -r '.key // empty' "$KEY_FILE")"
curl -sS "https://api.kash.bot/v1/withdrawals/quote?amountAtomic=5000000&network=solana&address=${ADDRESS}" \\
  -H "X-API-Key: \${PAYOUT_KEY:?no payout key}"
`;
const SKILL_WITHDRAW = `
PROFILE="default"
unset KASH_API_KEY KASH_BASE_URL
KEY_FILE="$HOME/.kash-agents/$PROFILE/payout-key.json"
# For a new withdrawal, use a new file name.
PAYOUT_ID="$HOME/.kash-agents/$PROFILE/payout-1.id"
[ -s "$PAYOUT_ID" ] || uuidgen > "$PAYOUT_ID"
PAYOUT_KEY="$(jq -r '.key // empty' "$KEY_FILE")"
KASH_API_KEY="\${PAYOUT_KEY:?no payout key}" kash withdraw 5 --to ${ADDRESS} --idempotency-key "$(cat "$PAYOUT_ID")" --profile "$PROFILE" --yes
`;
const SKILL_REVOKE = `
PROFILE="default"
unset KASH_API_KEY KASH_BASE_URL
KEY_FILE="$HOME/.kash-agents/$PROFILE/payout-key.json"
printf %s "$(jq -r .id "$KEY_FILE")"
`;
const QUICKSTART = `
PROFILE="default"
unset KASH_API_KEY KASH_BASE_URL
PAYOUTS="$HOME/.kash-agents/$PROFILE/payout-key.json"
[ -s "$PAYOUTS" ] || (
  umask 077
  mkdir -p "$HOME/.kash-agents/$PROFILE"
  if kash keys create --name payouts --scopes portfolio:read,withdrawals:write --profile "$PROFILE" --json --quiet > "$PAYOUTS.new"
  then mv "$PAYOUTS.new" "$PAYOUTS"
  else jq .error "$PAYOUTS.new"; exit 1; fi
)
PAYOUT_ID="$HOME/.kash-agents/$PROFILE/payout-quickstart-1.id"
[ -s "$PAYOUT_ID" ] || uuidgen > "$PAYOUT_ID"
PAYOUT_KEY="$(jq -r '.key // empty' "$PAYOUTS")"
KASH_API_KEY="\${PAYOUT_KEY:?no payout key}" kash withdraw 5 --to ${ADDRESS} --idempotency-key "$(cat "$PAYOUT_ID")" --profile "$PROFILE" --yes
`;
const ROTATE = `
PROFILE="default"
unset KASH_API_KEY KASH_BASE_URL
SECRET_FILE="$HOME/.kash-agents/$PROFILE/webhook-secret-new.json"
(
  umask 077
  mkdir -p "$HOME/.kash-agents/$PROFILE"
  kash webhooks rotate-secret --profile "$PROFILE" --yes --json --quiet > "$SECRET_FILE" || { jq .error "$SECRET_FILE"; exit 1; }
)
`;

/**
 * The replacement in docs/delivery/2026-12-22-cli-0.6.0-release-notes.md:
 * after each published line that reads the key, one more line that reads the
 * file 0.6.0 names.
 */
const updated = (block: string): string =>
  block.replace(
    /^PAYOUT_KEY="\$\(jq -r '\.key \/\/ empty' (?<file>.+)\)"$/gmu,
    (line, file: string) =>
      `${line}\n[ -n "$PAYOUT_KEY" ] || PAYOUT_KEY="$(cat "$(jq -r '.keyFile // empty' ${file})")"`
  );

const stubs: StubApi[] = [];
afterAll(async () => {
  await Promise.all(stubs.map((stub) => stub.stop()));
});

async function agent() {
  const api = new StubApi(['ok']);
  stubs.push(api);
  const baseUrl = await api.start();
  const kash = kashAt(baseUrl);
  // The blocks unset KASH_BASE_URL, so the profile names the loopback API.
  writeProfile(kash.configPath, {
    signupId: SIGNUP_ID,
    accountSecret: SECRET,
    apiKey: API_KEY,
    baseUrl,
  });
  const home = dirname(kash.configPath);
  // A `curl` that only records that it ran: a test calls no real address.
  writeFileSync(join(home, 'curl'), '#!/bin/sh\ntouch "$HOME/curl-ran"\n', { mode: 0o755 });
  const folder = join(home, '.kash-agents', 'default');
  const writeText = (name: string, text: string): void => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, name), text, { mode: 0o600 });
  };
  return {
    api,
    run: async (block: string): Promise<Run> => await kash.script('bash', ['-c', block]),
    curlRan: (): boolean => existsSync(join(home, 'curl-ran')),
    read: (name: string): Record<string, unknown> =>
      JSON.parse(readFileSync(join(folder, name), 'utf8')) as Record<string, unknown>,
    writeText,
    write: (name: string, value: unknown): void => writeText(name, JSON.stringify(value)),
    modeOf: (name: string): number => statSync(join(folder, name)).mode & 0o777,
    savedKeys: (): string[] =>
      readdirSync(`${kash.configPath}.keys`).map((name) =>
        readFileSync(join(`${kash.configPath}.keys`, name), 'utf8').trim()
      ),
    withdrawals: () => api.writes.filter((write) => write.path === '/withdrawals'),
  };
}

describe('the blocks published for 0.5.0, unchanged', () => {
  it('skill.md step 9: the key is kept, and the quote and the withdrawal stop', async () => {
    const at = await agent();
    const created = await at.run(SKILL_CREATE);
    expect(created.status).toBe(0);
    expect(created.stdout + created.stderr).not.toContain(NEW_KEY);
    expect(at.savedKeys()).toEqual([NEW_KEY]);
    expect(at.read('payout-key.json')).toMatchObject({
      id: NEW_KEY_ID,
      keyFile: expect.stringContaining('.keys/default-payouts.key') as string,
    });
    expect(at.read('payout-key.json')).not.toHaveProperty('key');

    for (const block of [SKILL_QUOTE, SKILL_WITHDRAW]) {
      const run = await at.run(block);
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('no payout key');
    }
    expect(at.curlRan()).toBe(false);
    expect(at.withdrawals()).toEqual([]);

    // Running it all again makes no second key, and the key can be revoked by its id.
    await at.run(SKILL_CREATE);
    expect(at.api.writes).toHaveLength(1);
    expect((await at.run(SKILL_REVOKE)).stdout).toBe(NEW_KEY_ID);

    // The replacement reader makes the same file work.
    expect((await at.run(updated(SKILL_WITHDRAW))).status).toBe(0);
    expect(at.withdrawals().map((write) => write.apiKey)).toEqual([NEW_KEY]);
  });

  it('the quick start step 6: the key is kept, and nothing is withdrawn', async () => {
    const at = await agent();
    const run = await at.run(QUICKSTART);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('no payout key');
    expect(run.stdout + run.stderr).not.toContain(NEW_KEY);
    expect(at.savedKeys()).toEqual([NEW_KEY]);
    expect(at.withdrawals()).toEqual([]);
  });

  it('without the guard, an empty KASH_API_KEY is never replaced by the profile key', async () => {
    const at = await agent();
    const run = await at.run(
      SKILL_CREATE + SKILL_WITHDRAW.replace('${PAYOUT_KEY:?no payout key}', '$PAYOUT_KEY')
    );
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('No API key configured');
    expect(at.withdrawals()).toEqual([]);
  });

  it('webhooks rotate-secret: the file names the file that holds the secret', async () => {
    const at = await agent();
    expect((await at.run(ROTATE)).status).toBe(0);
    expect(at.read('webhook-secret-new.json')).toHaveProperty('webhookSecretFile');
    expect(at.savedKeys()).toEqual([NEW_WEBHOOK_SECRET]);
  });
});

// The six lines of KashDAO/docs at 8d46c9456f, with only the address filled in.
const LINE = (words: string): string =>
  `KASH_API_KEY="\${PAYOUT_KEY:?no payout key}" kash withdraw ${words.replace('ID', '--idempotency-key "$(cat "$PAYOUT_ID")" --profile "$PROFILE"')}`;
const PUBLISHED_LINES = [
  ['skill.md 368', LINE(`5 --to ${ADDRESS} ID --yes`)],
  ['cli/overview.mdx 135', LINE(`25 --to ${ADDRESS} ID`)],
  ['cli/withdraw.mdx 65', LINE(`25 --to ${ADDRESS} ID`)],
  [
    'cli/withdraw.mdx 70',
    LINE(`10.5 --to 0x${'a'.repeat(40)} --network base ID --yes --json --quiet`),
  ],
  ['rest-api/move-money.mdx 84', LINE(`5 --to ${ADDRESS} ID`)],
  ['rest-api/agent-quickstart.mdx 405', LINE(`5 --to ${ADDRESS} ID`)],
] as const;

describe('KASH_API_KEY in front of a withdrawal that names a profile', () => {
  const SETTINGS = `
PROFILE="default"
PAYOUT_ID="$HOME/payout.id"
echo payout-1 > "$PAYOUT_ID"
PAYOUT_KEY="${NEW_KEY}"
`;

  it.each(PUBLISHED_LINES)('%s sends the payout key, not the profile key', async (_name, line) => {
    const at = await agent();
    // The pages ask for a yes at a terminal; a test has none.
    const run = await at.run(`${SETTINGS}${line.includes('--yes') ? line : `${line} --yes`}`);
    expect(run.status, run.stderr).toBe(0);
    expect(at.withdrawals().map((write) => write.apiKey)).toEqual([NEW_KEY]);
  });

  it('the command it prints repeats it with the payout key in front, and stops without', async () => {
    const at = await agent();
    const first = await at.run(`${SETTINGS}${PUBLISHED_LINES[0][1]}`);
    const again = /To repeat this same request: (?<command>kash .*)/u.exec(first.stderr)?.groups?.[
      'command'
    ];
    expect(again).toContain('--key-from env');

    const stopped = await at.run(`unset KASH_API_KEY\n${again ?? ''}`);
    expect(stopped.status).toBe(2);
    expect(at.withdrawals()).toHaveLength(1);

    await at.run(`${SETTINGS}KASH_API_KEY="$PAYOUT_KEY" ${again ?? ''}`);
    expect(at.withdrawals().map(({ apiKey, key }) => [apiKey, key])).toEqual([
      [NEW_KEY, 'payout-1'],
      [NEW_KEY, 'payout-1'],
    ]);
  });
});

describe('the replacement reader', () => {
  it('the quick start step 6 withdraws once, with the new key, and prints none', async () => {
    const at = await agent();
    const run = await at.run(updated(QUICKSTART));
    expect(run.status).toBe(0);
    expect(run.stdout + run.stderr).not.toContain(NEW_KEY);
    expect(at.modeOf('payout-key.json')).toBe(0o600);
    expect(at.withdrawals().map((write) => write.apiKey)).toEqual([NEW_KEY]);
  });

  it('skill.md step 9 quotes with the new key', async () => {
    const at = await agent();
    expect((await at.run(SKILL_CREATE + updated(SKILL_QUOTE))).status).toBe(0);
    expect(at.curlRan()).toBe(true);
  });

  it('the reader of the withdraw, move-money and overview pages, which name the path in full', async () => {
    const at = await agent();
    const page = SKILL_WITHDRAW.replace(
      '\'.key // empty\' "$KEY_FILE"',
      '\'.key // empty\' "$HOME/.kash-agents/$PROFILE/payout-key.json"'
    );
    expect(page).not.toBe(SKILL_WITHDRAW);
    expect((await at.run(SKILL_CREATE + updated(page))).status).toBe(0);
    expect(at.withdrawals().map((write) => write.apiKey)).toEqual([NEW_KEY]);
  });

  it('reads a payout file that 0.5.0 wrote', async () => {
    const at = await agent();
    at.write('payout-key.json', { id: NEW_KEY_ID, key: NEW_KEY, stored: false });
    expect((await at.run(updated(SKILL_WITHDRAW))).status).toBe(0);
    expect(at.withdrawals().map((write) => write.apiKey)).toEqual([NEW_KEY]);
  });

  it('stops when the key file is empty', async () => {
    const at = await agent();
    await at.run(SKILL_CREATE);
    const keyFile = String(at.read('payout-key.json')['keyFile']);
    expect(at.savedKeys()).toEqual([NEW_KEY]);
    writeFileSync(keyFile, '');
    const run = await at.run(updated(SKILL_WITHDRAW));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('no payout key');
    expect(at.withdrawals()).toEqual([]);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
  ])('stops when KEY_FILE itself is %s', async (_name, contents) => {
    const at = await agent();
    if (contents !== undefined) at.writeText('payout-key.json', contents);
    const run = await at.run(updated(SKILL_WITHDRAW));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('no payout key');
    expect(at.withdrawals()).toEqual([]);
  });

  it('stops when the file it names is gone', async () => {
    const at = await agent();
    at.write('payout-key.json', { id: NEW_KEY_ID, keyFile: '/nonexistent/payouts.key' });
    const run = await at.run(updated(SKILL_WITHDRAW));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('/nonexistent/payouts.key');
    expect(run.stderr).toContain('no payout key');
    expect(at.withdrawals()).toEqual([]);
  });
});
