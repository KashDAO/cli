/**
 * Inline docs footers for `--help` output.
 *
 * Every top-level command registered with the CLI gets a footer line
 * pointing at the matching docs page. Keeps the help output skimmable
 * while still giving users (and AI agents reading `kash docs --json`)
 * a deep-link to the prose explanation.
 *
 * Footer text is appended via Commander's `addHelpText('after', ...)`,
 * which appears after `Examples:` (when present) but before Commander's
 * own boilerplate. Commands that already have an `addHelpText` block
 * stack with this one — order is registration order.
 */

import type { Command } from 'commander';

const DOCS_BASE_URL = 'https://docs.kash.bot/developer-docs/cli';

/**
 * Append a one-line "More: <url>" footer to the command's `--help`
 * output. The URL is composed from `DOCS_BASE_URL` + the supplied
 * slug. Pass slug `overview` to point at the CLI index page.
 *
 * Typical usage at the registration site:
 *
 * ```ts
 * import { withDocsFooter } from '../utils/help-footer.js';
 *
 * const marketsCommand = withDocsFooter(
 *   new Command('markets').description('…'),
 *   'markets'
 * );
 * ```
 *
 * The helper returns the same command instance so it can be chained
 * inline with the rest of the builder.
 */
export function withDocsFooter(cmd: Command, slug: string): Command {
  cmd.addHelpText('after', `\nMore: ${DOCS_BASE_URL}/${slug}\n`);
  return cmd;
}

/** The commands whose docs page, named after the command, is published. */
const DOCUMENTED: ReadonlySet<string> = new Set([
  'account',
  'auth',
  'completion',
  'config',
  'conversations',
  'docs',
  'explain',
  'health',
  'markets',
  'portfolio',
  'quote',
  'redeem',
  'requests',
  'schema',
  'setup',
  'trace',
  'trade',
  'version',
  'webhooks',
  'with-retry',
]);

/**
 * Apply a docs-footer line to every top-level command registered on
 * the root program: its own page, or the CLI's index page.
 *
 * Call this AFTER all `program.addCommand(...)` calls so we walk the
 * fully-populated tree.
 */
export function attachDocsFooters(program: Command): void {
  for (const cmd of program.commands) {
    withDocsFooter(cmd, DOCUMENTED.has(cmd.name()) ? cmd.name() : 'overview');
  }
}
