/**
 * Run `kash` from source as a real process, the way a shell or a script
 * does, so a test sees its exit status, both streams and what it sent.
 * `KASH_TEST_ENTRY` names another build to run, such as an installed package.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ENTRY = process.env['KASH_TEST_ENTRY'] ?? resolve(import.meta.dirname, '../../src/index.ts');
/** Runs TypeScript. A test that changes `NODE_OPTIONS` keeps it. */
export const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

export type Run = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export type Kash = {
  /** The config file every run of this home uses. */
  readonly configPath: string;
  readonly start: (args: readonly string[]) => { child: ChildProcess; done: Promise<Run> };
  readonly run: (...args: string[]) => Promise<Run>;
  /** Run a script that calls `kash` by name, with more environment if given. */
  readonly script: (
    command: string,
    args: readonly string[],
    more?: Readonly<Record<string, string>>
  ) => Promise<Run>;
  /**
   * Run a command this CLI printed as an agent does that may start `kash` and
   * nothing else: no shell, and no KASH_* setting but `env`.
   */
  readonly follow: (
    printed: string,
    env?: Readonly<Record<string, string>>,
    cwd?: string
  ) => Promise<Run>;
};

/** A `kash` with a home of its own and no other setting than `env`. */
export function kashAt(baseUrl: string, env: Readonly<Record<string, string>> = {}): Kash {
  const home = mkdtempSync(join(tmpdir(), 'kash-run-'));
  const configPath = join(home, 'config.json');
  const bare = {
    PATH: `${home}:${process.env['PATH'] ?? ''}`,
    HOME: home,
    // `with-retry` starts its attempts with the same Node options.
    NODE_OPTIONS: `--import=${TSX}`,
  };
  const settings = {
    ...bare,
    KASH_CONFIG: configPath,
    KASH_BASE_URL: baseUrl,
    ...env,
  };
  const start: Kash['start'] = (args) => spawned(process.execPath, [ENTRY, ...args], settings);
  // The `kash` a script finds on its PATH.
  writeFileSync(join(home, 'kash'), `#!/bin/sh\nexec "${process.execPath}" "${ENTRY}" "$@"\n`, {
    mode: 0o755,
  });
  return {
    configPath,
    start,
    run: async (...args) => await start(args).done,
    script: async (command, args, more = {}) =>
      await spawned(command, args, { ...settings, ...more }).done,
    follow: async (printed, more = {}, cwd) => {
      const [command, ...args] = wordsOf(printed);
      if (command !== 'kash') throw new Error(`not a kash command: ${printed}`);
      return await spawned(command, args, { ...bare, ...more }, cwd).done;
    },
  };
}

/** The words of a command line; anything only a shell would act on is refused. */
function wordsOf(line: string): string[] {
  const plain = line.replace(/'[^']*'|\\'/gu, '');
  if (/[$`"|&;<>*?~()\\]/u.test(plain)) throw new Error(`needs a shell: ${line}`);
  return (line.match(/(?:'[^']*'|\\'|[^\s'\\])+/gu) ?? []).map((word) =>
    word.replace(/'([^']*)'|\\'/gu, (whole, quoted: string | undefined) => quoted ?? whole[1] ?? '')
  );
}

function spawned(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  cwd?: string
): ReturnType<Kash['start']> {
  const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const done = new Promise<Run>((settle) => {
    child.on('close', (status) => settle({ status, stdout, stderr }));
  });
  return { child, done };
}
