/**
 * The confirmation every command needs before it deletes or overwrites a
 * stored agent account secret (`config reset`, `config remove`, `config
 * import`).
 *
 * The secret is the only credential that controls an agent account and the
 * USDC it holds, and Kash cannot recover it. So the loss is never implied
 * by a mode: without `--yes` a run with no terminal, `--json` or `--quiet`
 * is refused before anything is written, and a terminal is asked a question
 * that names the secret and what losing it means.
 */

import readline from 'node:readline/promises';

import { CliValidationError } from '../errors.js';

import type { GlobalOptions } from './global-options.js';

/** A profile whose account secret a command would delete or overwrite. */
export type SecretAtRisk = {
  readonly profile: string;
  readonly file: string;
};

/**
 * Resolve to `true` when the command may go on, `false` when the person at
 * the terminal declined. Throws INVALID_INPUT when a secret is at risk, no
 * `--yes` was given and the run cannot ask.
 */
export async function confirmSecretLoss(
  atRisk: readonly SecretAtRisk[],
  context: {
    /** What the command does, for the messages ("Resetting the config"). */
    readonly action: string;
    readonly yes: boolean;
    readonly globals: Pick<GlobalOptions, 'json' | 'quiet'>;
  }
): Promise<boolean> {
  if (atRisk.length === 0 || context.yes) return true;
  const profiles = atRisk.map((entry) => `"${entry.profile}"`).join(', ');
  const files = atRisk.map((entry) => entry.file).join(', ');
  const interactive =
    process.stdin.isTTY === true && !context.globals.json && !context.globals.quiet;
  if (!interactive) {
    throw new CliValidationError(
      `${context.action} would delete the agent account secret of profile ${profiles}, and this run cannot ask you to confirm (no terminal, or --json/--quiet).`,
      `Whoever holds the secret controls the account and its funds, and it cannot be recovered. Back up ${files} first; re-run with --yes only if you mean to give the account up.`,
      'yes'
    );
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(
      `${context.action} deletes the agent account secret of profile ${profiles} (${files}). ` +
        'The secret is the only way to control the account and its funds, and it cannot be recovered. ' +
        'Delete it? [y/N] '
    );
    return answer.trim().toLowerCase().startsWith('y');
  } finally {
    rl.close();
  }
}
