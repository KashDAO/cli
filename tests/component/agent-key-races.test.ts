/**
 * Two `kash keys create` runs that overlap on one profile, as real processes
 * against the loopback account API (`tests/support/stub-accounts.ts`).
 *
 * The second run finds the first one's request pending and sends it again. It
 * may revoke the key that request issued only once the first run can no longer
 * report it: a run that ends with 0 has handed over a key that works.
 */

import { readFileSync } from 'node:fs';

import { afterAll, describe, expect, it } from 'vitest';

import { bareCommands } from '../support/bare-commands.js';
import { kashAt, type Run } from '../support/run-kash.js';
import { StubAccounts } from '../support/stub-accounts.js';

import { readProfile, SECRET, SIGNUP_ID, writeProfile } from './agent-account-fixtures.js';

/** Where `keys create` puts the key, and the flags that ask for it. */
const FLAGS = { saved: [], printed: ['--show-key'], stored: ['--store'] } as const;
type Destination = keyof typeof FLAGS;

const stubs: StubAccounts[] = [];
afterAll(async () => {
  await Promise.all(stubs.map((stub) => stub.stop()));
});

async function setUp() {
  const stub = new StubAccounts();
  stubs.push(stub);
  const baseUrl = await stub.start();
  const kash = kashAt(baseUrl);
  writeProfile(kash.configPath, { accountSecret: SECRET, baseUrl, signupId: SIGNUP_ID });
  const create = (to: Destination): ReturnType<typeof kash.start> =>
    kash.start(['keys', 'create', '--name', 'k', '--json', ...FLAGS[to]]);
  return { stub, kash, create };
}

/** The key a run handed over, from where it put it. `undefined` when it refused. */
function handedOver(run: Run, to: Destination, configPath: string): string | undefined {
  if (run.status !== 0) return undefined;
  if (to === 'stored') return readProfile(configPath).apiKey;
  const shown = JSON.parse(run.stdout) as { key?: string; keyFile?: string };
  return to === 'printed' ? shown.key : readFileSync(shown.keyFile ?? '', 'utf8').trim();
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const never = (): Promise<never> => new Promise(() => undefined);

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await pause(5);
}

describe.each([['saved'], ['printed'], ['stored']] as const)(
  'overlapping runs of kash keys create, the key %s',
  (to) => {
    // RED before 2026-12-22: the second run revoked the key the first had reported.
    it('the second run leaves a key the first run has reported', async () => {
      const { stub, kash, create } = await setUp();
      // The first answer comes once the second run has asked for the same key;
      // the second answer once the first run has ended.
      const ended: { first?: Promise<Run> } = {};
      stub.hold = (asked) => {
        if (asked === 'issue') return until(() => stub.asked.includes('replay'));
        return asked === 'replay' ? ended.first : undefined;
      };
      ended.first = create(to).done;
      await until(() => stub.asked.length === 1);
      const second = await create(to).done;

      const reported = handedOver(await ended.first, to, kash.configPath);
      expect(stub.isActive(reported)).toBe(true);
      expect(second.status).toBe(1);
      expect(second.stdout + second.stderr).toContain('CONFLICT');
      expect(stub.asked).not.toContain('revoke');
      expect(readProfile(kash.configPath).keyRequestPending).toBeUndefined();
    }, 60_000);

    it('the first run refuses when the second has replaced its key', async () => {
      const { stub, kash, create } = await setUp();
      let secondEnded = false;
      stub.hold = (asked) =>
        asked === 'issue' && stub.asked.length === 1 ? until(() => secondEnded) : undefined;
      const first = create(to).done;
      await until(() => stub.asked.length === 1);
      const second = await create(to).done;
      secondEnded = true;

      expect((await first).status).toBe(1);
      expect(stub.isActive(handedOver(second, to, kash.configPath))).toBe(true);
      expect(stub.activeCount()).toBe(1);
    }, 60_000);

    it('a run that dies while it revokes leaves a request the next run finishes', async () => {
      const { stub, kash, create } = await setUp();
      // The first run is killed before its answer, the second at its revoke.
      stub.hold = never;
      const first = create(to);
      await until(() => stub.asked.length === 1);
      first.child.kill('SIGKILL');
      await first.done;
      stub.hold = (asked) => (asked === 'revoke' ? never() : undefined);
      const second = create(to);
      await until(() => stub.asked.includes('revoke'));
      second.child.kill('SIGKILL');
      await second.done;

      stub.hold = () => undefined;
      const third = await create(to).done;
      expect(stub.isActive(handedOver(third, to, kash.configPath))).toBe(true);
      expect(stub.activeCount()).toBe(1);
    }, 60_000);

    it('whatever the gap, every key a run reports works', async () => {
      for (let gap = 0; gap <= 900; gap += 100) {
        const { stub, kash, create } = await setUp();
        stub.hold = (asked) => (asked === 'revoke' ? undefined : pause(300));
        const first = create(to).done;
        await pause(gap);
        const runs = await Promise.all([first, create(to).done]);
        const works = runs
          .map((run) => handedOver(run, to, kash.configPath))
          .filter((key) => key !== undefined)
          .map((key) => stub.isActive(key));
        expect(works, `gap ${String(gap)}`).not.toContain(false);
        expect(works.length, `gap ${String(gap)}`).toBeGreaterThan(0);
      }
    }, 180_000);
  }
);

describe('kash keys create into a closed pipe', () => {
  it('does not end with 0, and names the key nobody read', async () => {
    const { stub, create } = await setUp();
    const run = create('printed');
    run.child.stdout?.destroy();
    const { status, stderr } = await run.done;
    expect(stub.activeCount()).toBe(1);
    expect(status).toBe(1);
    expect(bareCommands(stderr)).toMatch(/kash keys revoke 7f3e4d5c-/);
  }, 60_000);

  it('names the file of a key it saved', async () => {
    const { stub, kash, create } = await setUp();
    const run = create('saved');
    run.child.stdout?.destroy();
    const { status, stderr } = await run.done;
    expect(stub.activeCount()).toBe(1);
    expect(status).toBe(1);
    expect(stderr).toContain(`${kash.configPath}.keys/default-k.key`);
    expect(stderr).not.toContain('kash_test_');
  }, 60_000);
});
