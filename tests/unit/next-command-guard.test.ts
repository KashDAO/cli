/**
 * Every `kash …` command the CLI prints is built by `nextCommand`, so it acts
 * on the key, profile and files of the run that printed it. This reads the
 * source: a command written out in a string fails here unless it is help text
 * or listed below with the reason it may name none of them.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ERROR_CATALOG } from '../../src/error-catalog.js';
import { noteRunIdentity } from '../../src/utils/client.js';
import { nextCommand, setRunIdentity, TAKES_ACCOUNT } from '../../src/utils/next-command.js';

const SRC = join(import.meta.dirname, '../../src');

/** The commands each file writes out, and why they may name no profile or key. */
const WRITTEN_OUT: Readonly<Record<string, readonly [why: string, ...commands: string[]]>> = {
  'commands/config/import.ts': ['the export is run on another machine', 'kash config'],
  'commands/explain.ts': ['reads no profile and no key', 'kash explain'],
  'commands/schema.ts': ['reads no profile and no key', 'kash schema'],
  'commands/version.ts': ['reads no profile and no key', 'kash version'],
  'commands/with-retry.ts': ['the usage of the wrapper itself', 'kash with-retry'],
  'completion.ts': ['shell completion: any command', 'kash <command>'],
  'error-catalog.ts': [
    'the catalogue `kash explain` prints for any run; CliError routes the actions of one run',
    'kash --max-retries',
    'kash --timeout-ms',
    'kash <command>',
    'kash auth',
    'kash config',
    'kash explain',
    'kash keys',
    'kash requests',
    'kash schema',
    'kash setup',
    'kash trade',
    'kash version',
  ],
  'errors.ts': [
    'usage errors, before any command ran: help, the command list and a corrected name',
    'kash --help',
    'kash <command>',
    'kash docs',
    'kash ${…}',
  ],
  'index.ts': ['the introduction', 'kash --help'],
  'utils/filter.ts': ['help', 'kash --help'],
  'utils/global-options.ts': ['names the command that was refused', 'kash ${…}'],
  'utils/intro.ts': [
    'the introduction a bare `kash` prints, before any profile exists',
    'kash --help',
    'kash docs',
    'kash markets',
    'kash setup',
    'kash trade',
  ],
  'utils/next-command.ts': ['the builder', 'kash ${…}'],
  'utils/retry-run.ts': ['names the process that is gone', 'kash with-retry'],
};

/** Commander calls whose text is help: it describes a command, for any run. */
const HELP_CALLS = new Set([
  'addHelpText',
  'argument',
  'description',
  'option',
  'requiredOption',
  'summary',
]);

const COMMANDS = new Set([
  ...readdirSync(join(SRC, 'commands')).map((name) => name.replace(/\.ts$/u, '')),
  '<command>',
]);
const COMMAND = /\bkash (?<word>--?[a-z][a-z-]*|<?[a-z][a-z-]*>?)/gu;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.generated.ts') ? [path] : [];
  });
}

/** Each command written out in a string of `text` that is not help. */
function writtenOut(text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      HELP_CALLS.has(node.expression.name.text)
    ) {
      // The text of the call itself is help; what it is called on is not.
      visit(node.expression.expression);
      return;
    }
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      for (const match of node.text.matchAll(COMMAND)) {
        const word = match.groups?.['word'] ?? '';
        if (word.startsWith('-') || COMMANDS.has(word)) found.push(match[0]);
      }
      // `kash ${name}`: a command whose words are filled in.
      if (/\bkash $/u.test(node.text) && !ts.isStringLiteral(node)) found.push('kash ${…}');
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true));
  return found;
}

describe('the scan', () => {
  it('finds a command in every kind of string, and not in help or a comment', () => {
    expect(writtenOut("log.info('Run `kash keys list`.');")).toEqual(['kash keys']);
    expect(writtenOut('const a = `${b} kash --profile ${c} trade`;')).toEqual(['kash --profile']);
    expect(writtenOut('const a = `x ${b} then kash recover`;')).toEqual(['kash recover']);
    expect(writtenOut('const a = `kash ${words}`;')).toEqual(['kash ${…}']);
    expect(writtenOut("new Command('x').description('see kash keys list'); // kash docs")).toEqual(
      []
    );
    expect(writtenOut("log.info('another kash process');")).toEqual([]);
  });
});

it('every command the CLI prints comes from nextCommand', () => {
  const found = Object.fromEntries(
    sourceFiles(SRC).flatMap((path) => {
      const commands = [...new Set(writtenOut(readFileSync(path, 'utf8')))].sort();
      return commands.length === 0 ? [] : [[relative(SRC, path), commands]];
    })
  );
  expect(found).toEqual(
    Object.fromEntries(
      Object.entries(WRITTEN_OUT).map(([file, [, ...commands]]) => [file, commands.sort()])
    )
  );
});

it('the commands that get --account are the ones that take it', () => {
  const marked = sourceFiles(join(SRC, 'commands')).flatMap((path) =>
    /actsForAccount\(/u.test(readFileSync(path, 'utf8'))
      ? [relative(join(SRC, 'commands'), path).replace(/[/.].*$/u, '')]
      : []
  );
  expect(new Set(marked)).toEqual(TAKES_ACCOUNT);
});

/** The first two words of every `nextCommand(...)` in `text`; `undefined` where they are not written there. */
function builtHere(text: string): (string | undefined)[] {
  const file = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
  const constants = new Map<string, ts.Expression>();
  const wordsOf = (node: ts.Expression | undefined): string | undefined => {
    if (node === undefined) return undefined;
    if (ts.isStringLiteralLike(node)) return node.text.split(' ').slice(0, 2).join(' ');
    if (ts.isIdentifier(node)) return wordsOf(constants.get(node.text));
    if (!ts.isArrayLiteralExpression(node)) return undefined;
    const [first, second] = node.elements;
    if (first === undefined || !ts.isStringLiteralLike(first)) return undefined;
    const next = second !== undefined && ts.isStringLiteralLike(second) ? ` ${second.text}` : '';
    return `${first.text}${next}`;
  };
  const found: (string | undefined)[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      constants.set(node.name.text, node.initializer);
    }
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'nextCommand') {
      found.push(wordsOf(node.arguments[0]));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('a run that ignored KASH_BASE_URL', () => {
  /** Commands that send nothing to an address. */
  const SENDS_NOTHING = new Set([
    '--help',
    'auth',
    'config',
    'docs',
    'explain',
    'schema',
    'version',
  ]);
  /** Calls whose words come from the caller: their commands are followed in `printed-commands.test.ts`. */
  const WORDS_FROM_CALLER = { 'errors.ts': 1, 'utils/money-request.ts': 2 };

  afterEach(() => {
    vi.unstubAllEnvs();
    setRunIdentity(undefined);
  });

  it('prints its own address in every command there is, whatever key the command takes', () => {
    const calls = sourceFiles(SRC).flatMap((path) =>
      builtHere(readFileSync(path, 'utf8')).map((words) => ({ file: relative(SRC, path), words }))
    );
    const unread: Record<string, number> = {};
    for (const { file, words } of calls) {
      if (words === undefined) unread[file] = (unread[file] ?? 0) + 1;
    }
    expect(unread).toEqual(WORDS_FROM_CALLER);

    const catalogue = ERROR_CATALOG.flatMap(({ actions }) =>
      actions.flatMap((action) =>
        action.type === 'run_command' ? [action.command.replace(/^kash /u, '')] : []
      )
    );
    const all = [...calls.flatMap(({ words }) => words ?? []), ...catalogue];
    // A scan that finds nothing proves nothing.
    expect(all.length).toBeGreaterThan(60);

    vi.stubEnv('KASH_BASE_URL', 'https://exported.example.com');
    noteRunIdentity(
      {
        profile: 'agent',
        configPath: undefined,
        keyFrom: 'profile',
        baseUrl: undefined,
        account: undefined,
      },
      { profile: 'agent', baseUrl: 'https://own.example.com' }
    );
    const without = all.flatMap((words) =>
      ([undefined, 'profile', { file: '/k.key' }] as const).flatMap((key) => {
        const command = nextCommand(words, key === undefined ? {} : { key });
        const [first = ''] = words.split(' ');
        const named = command.includes(' --base-url https://own.example.com ');
        return named === SENDS_NOTHING.has(first) ? [command] : [];
      })
    );
    expect(without).toEqual([]);
  });
});
