/**
 * AS-89 and AS-91: agent account state is written only by compare-and-swap,
 * by construction (decision D52).
 *
 *   - The store's semantics: a write whose expected account no longer holds
 *     (a value, or the file's generation, which every write moves) is
 *     refused with CONFLICT and writes nothing, so a change undone since
 *     the read (ABA) is refused too. A write that sets values and finds the
 *     identical outcome already stored writes nothing and succeeds; a write
 *     that only removes fields never does.
 *   - No other write path: `updateConfig` and `clearConfigField` refuse an
 *     account field at runtime, and the type makes one a compile error
 *     (checked here by compiling calls that must not type-check).
 *   - The sweep (AS-92), over every file of `src/` with the TypeScript type
 *     checker, so a reference is found by the declaration it resolves to,
 *     in any form (a named or renamed import, a namespace member, an
 *     element access with a literal key, the function passed as a value):
 *       - `writeAgentAccount`, `removeAgentAccount`, `withAgentAccountLock`
 *         and `mutateProfile` are only called, and only from their
 *         allowlisted store functions;
 *       - `agentAccountFile` and `agentAccountDir` are only called, and only
 *         from the allowlisted callers listed below;
 *       - a raw file write, replace or delete (`RAW_WRITES`) whose path
 *         argument derives from either (a call of one, or a local bound to
 *         one, through any expression) appears only where allowlisted;
 *       - an element access with a computed key on a store module, which no
 *         checker can resolve, is refused;
 *       - every `updateAgentAccount` call names `expect`.
 *     Each allowlist entry must still be found, so the lists cannot go
 *     stale, and planted bypasses of each form must be refused.
 *     Not enforced: a path to an account file written out by hand, without
 *     the two path functions, and a path passed through a parameter into a
 *     raw write elsewhere (its caller of a path function is still listed).
 */

import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

import { agentAccountFile } from '../../../src/utils/agent-account-store.js';
import {
  clearConfigField,
  ConfigChangedError,
  readProfileState,
  readWholeFile,
  updateAgentAccount,
  updateConfig,
} from '../../../src/utils/config-store.js';
import { seedAgentAccount } from '../../support/agent-account-writes.js';

const SECRET = 'eXrdgfRnX2OzVqxbhFBQwtSPU6eVMTfNraPBXwKZKgg';
const OTHER_SECRET = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-ZyXwV';
const SIGNUP_ID = 'e4d8ff19-bae5-474a-ba55-fb23d6653a8e';
const KEY = 'kash_test_agentkeyagentkey1234';
const PENDING = {
  action: 'issue',
  idempotencyKey: 'this-run',
  name: 'kash-cli',
  createdAt: '2026-12-18T10:00:00.000Z',
} as const;

/** The account as the first seed below leaves it: generation 1. */
const ACCOUNT = {
  signupId: SIGNUP_ID,
  accountSecret: SECRET,
  signupPending: undefined,
  keyRequestPending: undefined,
  generation: 1,
} as const;

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC = join(PACKAGE_ROOT, 'src');

function tmpConfig(): string {
  return join(mkdtempSync(join(tmpdir(), 'kash-cli-cas-')), 'config.json');
}

function accountBytes(configPath: string): string {
  return readFileSync(agentAccountFile(configPath, 'default'), 'utf8');
}

describe('AS-89: updateAgentAccount is a compare-and-swap', () => {
  it('writes when the account is the expected one, at the next generation', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });

    const { account } = await updateAgentAccount(
      { expect: ACCOUNT, set: { keyRequestPending: PENDING } },
      { configPath }
    );

    expect(account).toEqual({ ...ACCOUNT, keyRequestPending: PENDING, generation: 2 });
    expect((await readProfileState({ configPath, profile: 'default' })).account).toEqual(account);
  });

  it('refuses with CONFLICT and writes nothing when any account field differs', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, {
      set: { accountSecret: SECRET, signupId: SIGNUP_ID, keyRequestPending: PENDING },
    });
    const before = accountBytes(configPath);

    // Another request's Idempotency-Key: the clear would drop a request this run never sent.
    const error = await updateAgentAccount(
      {
        expect: { ...ACCOUNT, keyRequestPending: { ...PENDING, idempotencyKey: 'another-run' } },
        unset: ['keyRequestPending'],
      },
      { configPath }
    ).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ConfigChangedError);
    expect(error).toMatchObject({ code: 'CONFLICT' });
    expect((error as Error).message).toBe(
      'The agent account of profile "default" changed while this command ran: another kash process wrote it. Nothing was written.'
    );
    expect(accountBytes(configPath)).toBe(before);
  });

  it('AS-91: refuses a change undone since the read (ABA): the values match, the generation moved', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, { set: { accountSecret: SECRET, signupId: SIGNUP_ID } });
    const { account: read } = await readProfileState({ configPath, profile: 'default' });
    // Another process stores a request and clears it: the values are back as read.
    await seedAgentAccount(configPath, { set: { keyRequestPending: PENDING } });
    await seedAgentAccount(configPath, { unset: ['keyRequestPending'] });
    const before = accountBytes(configPath);

    const error = await updateAgentAccount(
      { expect: read, set: { keyRequestPending: { ...PENDING, idempotencyKey: 'late-run' } } },
      { configPath }
    ).catch((cause: unknown) => cause);

    expect(read).toEqual(ACCOUNT);
    expect(error).toBeInstanceOf(ConfigChangedError);
    expect(accountBytes(configPath)).toBe(before);
    expect(JSON.parse(before)).toMatchObject({ generation: 3 });
  });

  it('AS-91: a missing account file reads as generation 0, and every write moves it by one', async () => {
    const configPath = tmpConfig();
    const empty = (await readProfileState({ configPath, profile: 'default' })).account;
    expect(empty.generation).toBe(0);
    const first = await seedAgentAccount(configPath, { set: { accountSecret: SECRET } });
    const second = await seedAgentAccount(configPath, { set: { signupId: SIGNUP_ID } });
    expect([first.account.generation, second.account.generation]).toEqual([1, 2]);
    expect(JSON.parse(accountBytes(configPath))).toMatchObject({ version: 1, generation: 2 });
    // A config-file write leaves the account, and its generation, alone.
    await updateConfig({ apiKey: KEY }, { configPath });
    expect((await readProfileState({ configPath, profile: 'default' })).account.generation).toBe(2);
    // Bookkeeping, never shown or exported.
    const whole = await readWholeFile({ configPath });
    expect(Object.keys(whole.profiles['default'] ?? {})).not.toContain('generation');
    expect(JSON.stringify(whole)).not.toContain('generation');
  });

  it('accepts the identical outcome of a write that sets values, and writes nothing', async () => {
    const configPath = tmpConfig();
    const pendingSignup = { idempotencyKey: 'k', termsVersion: '2025-06-01' };
    const { account: read } = await seedAgentAccount(configPath, {
      set: { accountSecret: SECRET, signupPending: pendingSignup },
    });
    // The winning run of the same sign-up stored the same id with the same secret.
    await seedAgentAccount(configPath, { set: { signupId: SIGNUP_ID }, unset: ['signupPending'] });
    const before = statSync(agentAccountFile(configPath, 'default')).mtimeMs;

    const { account } = await updateAgentAccount(
      { expect: read, set: { signupId: SIGNUP_ID }, unset: ['signupPending'] },
      { configPath }
    );

    expect(account).toEqual({ ...ACCOUNT, generation: 2 });
    expect(statSync(agentAccountFile(configPath, 'default')).mtimeMs).toBe(before);
  });

  it('AS-91: a write that only removes fields never takes the identical outcome', async () => {
    const configPath = tmpConfig();
    const { account: read } = await seedAgentAccount(configPath, {
      set: { accountSecret: SECRET, signupId: SIGNUP_ID, keyRequestPending: PENDING },
    });
    // Another run of the same request already cleared it.
    await seedAgentAccount(configPath, { unset: ['keyRequestPending'] });

    const error = await updateAgentAccount(
      { expect: read, unset: ['keyRequestPending'] },
      { configPath }
    ).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ConfigChangedError);
  });

  it('judges the identical outcome on the whole account, not only the written fields', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, {
      set: { accountSecret: OTHER_SECRET, signupId: SIGNUP_ID },
    });

    const error = await updateAgentAccount(
      {
        expect: {
          ...ACCOUNT,
          signupId: undefined,
          signupPending: { idempotencyKey: 'k', termsVersion: '2025-06-01' },
        },
        set: { signupId: SIGNUP_ID },
        unset: ['signupPending'],
      },
      { configPath }
    ).catch((cause: unknown) => cause);

    expect(error).toMatchObject({ code: 'CONFLICT' });
  });

  it('refuses when a config-file field it relies on changed (expectProfile)', async () => {
    const configPath = tmpConfig();
    await seedAgentAccount(configPath, {
      set: { accountSecret: SECRET, signupId: SIGNUP_ID, keyRequestPending: PENDING },
    });
    await updateConfig({ apiKey: KEY }, { configPath });

    const error = await updateAgentAccount(
      {
        expect: { ...ACCOUNT, keyRequestPending: PENDING },
        expectProfile: { apiKey: undefined },
        unset: ['keyRequestPending'],
        profile: { apiKey: 'kash_test_anotherkeyanotherkey12' },
      },
      { configPath }
    ).catch((cause: unknown) => cause);

    expect(error).toMatchObject({ code: 'CONFLICT' });
    expect((await readWholeFile({ configPath })).profiles['default']).toMatchObject({
      apiKey: KEY,
      keyRequestPending: PENDING,
    });
  });
});

describe('AS-89: there is no unconditional write of an account field', () => {
  it('updateConfig refuses an account field passed through a wider type', async () => {
    const configPath = tmpConfig();
    const widened: Record<string, unknown> = { accountSecret: SECRET };
    await expect(updateConfig(widened as never, { configPath })).rejects.toMatchObject({
      code: 'UNEXPECTED',
    });
    await expect(
      updateConfig({}, { configPath, unset: ['keyRequestPending'] as never })
    ).rejects.toMatchObject({ code: 'UNEXPECTED' });
    await expect(clearConfigField('accountSecret' as never, { configPath })).rejects.toMatchObject({
      code: 'UNEXPECTED',
    });
    await expect(
      updateAgentAccount({ expect: ACCOUNT, profile: widened as never }, { configPath })
    ).rejects.toMatchObject({ code: 'UNEXPECTED' });
    expect(readdirSync(dirname(configPath))).toEqual([]);
  });

  it('the types make every unconditional account write a compile error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kash-cli-cas-types-'));
    const store = join(SRC, 'utils', 'config-store.js');
    const format = join(SRC, 'utils', 'config-file.js');
    const forbidden = [
      `updateConfig({ accountSecret: 's' });`,
      `updateConfig({}, { unset: ['keyRequestPending'] });`,
      `clearConfigField('signupId');`,
      `updateAgentAccount({ set: { signupId: 'x' } });`,
      `updateAgentAccount({ expect: { signupId: undefined }, unset: ['signupPending'] });`,
      `const wide: CliConfig = {}; updateConfig(wide);`,
      `deleteProfile('p', {});`,
      `deleteConfig({});`,
      `writeWholeFile({ version: 1, profiles: {} }, {});`,
    ];
    const allowed = `updateConfig({ apiKey: 'kash_x' }); clearConfigField('apiKey');`;
    const file = join(dir, 'probe.ts');
    writeFileSync(
      file,
      [
        // One line, so each forbidden call's line number is its index plus two.
        `import { clearConfigField, deleteConfig, deleteProfile, updateAgentAccount, updateConfig, writeWholeFile } from ${JSON.stringify(store)}; import type { CliConfig } from ${JSON.stringify(format)};`,
        allowed,
        ...forbidden,
      ].join('\n')
    );
    const program = ts.createProgram([file], {
      strict: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      types: ['node'],
      typeRoots: [join(PACKAGE_ROOT, 'node_modules', '@types')],
    });
    const errorLines = new Set(
      ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file?.fileName === file && d.start !== undefined)
        .map((d) => (d.file as ts.SourceFile).getLineAndCharacterOfPosition(d.start as number).line)
    );
    // Line 0 is the import and line 1 the allowed calls: both compile.
    expect(errorLines.has(0)).toBe(false);
    expect(errorLines.has(1)).toBe(false);
    for (const [index, call] of forbidden.entries()) {
      expect(errorLines.has(index + 2), `compiles, and must not: ${call}`).toBe(true);
    }
  }, 60_000);
});

/** The guarded functions: each is reached only from the callers allowlisted for it. */
const GUARDED: Record<string, { readonly file: string; readonly callers: readonly string[] }> = {
  // The raw writers of an account file, and the read-modify-write around them.
  writeAgentAccount: {
    file: 'utils/agent-account-store.ts',
    callers: ['utils/config-store.ts :: mutateProfile', 'utils/config-store.ts :: writeWholeFile'],
  },
  removeAgentAccount: {
    file: 'utils/agent-account-store.ts',
    callers: ['utils/config-store.ts :: deleteProfile', 'utils/config-store.ts :: deleteConfig'],
  },
  withAgentAccountLock: {
    file: 'utils/agent-account-store.ts',
    callers: ['utils/config-store.ts :: mutateProfile', 'utils/config-store.ts :: writeWholeFile'],
  },
  mutateProfile: {
    file: 'utils/config-store.ts',
    callers: [
      'utils/config-store.ts :: updateConfig',
      'utils/config-store.ts :: clearConfigField',
      'utils/config-store.ts :: updateAgentAccount',
    ],
  },
  // The account paths: every caller is named, so a new one is reviewed here.
  agentAccountFile: {
    file: 'utils/agent-account-store.ts',
    callers: [
      'commands/config/import.ts :: secretsLost',
      'utils/agent-account-store.ts :: agentAccountFingerprint',
      'utils/agent-account-store.ts :: readAgentAccountRecord',
      'utils/agent-account-store.ts :: removeAgentAccount',
      'utils/agent-account-store.ts :: withAgentAccountLock',
      'utils/agent-account-store.ts :: writeAgentAccount',
      'utils/config-file.ts :: refuseInlineAgentAccount',
      'utils/config-store.ts :: agentAccountEntries',
      'utils/config-store.ts :: readConfig',
      'utils/config-store.ts :: profileExists',
    ],
  },
  agentAccountDir: {
    file: 'utils/agent-account-store.ts',
    callers: [
      'utils/agent-account-store.ts :: agentAccountFile',
      'utils/agent-account-store.ts :: readAccountDir',
      'utils/agent-account-store.ts :: removeAgentAccount',
      'utils/agent-account-store.ts :: removeAgentAccountDirIfEmpty',
      'utils/agent-account-store.ts :: withAgentAccountLock',
      'utils/agent-account-store.ts :: writeAgentAccount',
      'utils/config-store.ts :: deleteConfig',
    ],
  },
};

/** The account path functions: what a raw file write's path may derive from. */
const PATH_FUNCTIONS = ['agentAccountFile', 'agentAccountDir'] as const;

/** Calls that write, replace or delete a file by its first argument. */
const RAW_WRITES = new Set([
  'appendFile',
  'appendFileSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'createWriteStream',
  'link',
  'linkSync',
  'open',
  'openSync',
  'rename',
  'renameSync',
  'rm',
  'rmSync',
  'rmdir',
  'rmdirSync',
  'symlink',
  'symlinkSync',
  'truncate',
  'truncateSync',
  'unlink',
  'unlinkSync',
  'writeFile',
  'writeFileAtomic',
  'writeFileSync',
]);

/** The raw file writes whose path derives from an account path, each where it may be. */
const RAW_WRITES_ALLOWED = [
  'utils/agent-account-store.ts :: removeAgentAccount :: unlink',
  'utils/agent-account-store.ts :: removeAgentAccountDirIfEmpty :: rmdir',
  'utils/agent-account-store.ts :: writeAgentAccount :: unlink',
  'utils/agent-account-store.ts :: writeAgentAccount :: writeFileAtomic',
];

/** Every TypeScript source file of the CLI. */
function sourceFiles(dir: string = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** One finding of the sweep: a reference it refuses, or one it records. */
type Reference = {
  /** `<file> :: <enclosing function>`, the file relative to `src/` (or the planted file's name). */
  readonly site: string;
  readonly name: string;
  readonly call: boolean;
};

type SweepResult = {
  readonly files: readonly string[];
  /** Every reference to a guarded function, resolved by the type checker. */
  readonly references: readonly Reference[];
  /** Raw file writes whose path derives from an account path: `<site> :: <callee>`. */
  readonly rawWrites: readonly string[];
  /** Element accesses on a store module with a computed key, which no checker can resolve. */
  readonly unresolved: readonly string[];
  /** The `updateAgentAccount` calls, with whether each names `expect`. */
  readonly casCalls: readonly { readonly site: string; readonly namesExpect: boolean }[];
};

/**
 * Sweep the CLI source, and `planted` files beside it, with the TypeScript
 * type checker, so a reference is found by what it resolves to, whatever
 * its form: a named or renamed import, a namespace member
 * (`store.writeAgentAccount`), an element access with a literal key
 * (`store['writeAgentAccount']`), or the function passed as a value.
 */
function sweep(planted: readonly string[] = []): SweepResult {
  const config = ts.readConfigFile(join(PACKAGE_ROOT, 'tsconfig.json'), (path) =>
    ts.sys.readFile(path)
  );
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, PACKAGE_ROOT);
  const program = ts.createProgram({
    rootNames: [...parsed.fileNames, ...planted],
    options: { ...parsed.options, noEmit: true },
  });
  const checker = program.getTypeChecker();
  const site = (file: ts.SourceFile, node: ts.Node): string => {
    const name = file.fileName.startsWith(SRC)
      ? relative(SRC, file.fileName).split(sep).join('/')
      : basename(file.fileName);
    return `${name} :: ${enclosingName(node)}`;
  };
  const storeFiles = new Set(
    ['utils/agent-account-store.ts', 'utils/config-store.ts'].map((file) => join(SRC, file))
  );

  // The declarations each guarded name, and the compare-and-swap, stand for.
  const guarded = new Map<ts.Declaration, string>();
  const declared: [string, string][] = [
    ...Object.entries(GUARDED).map(([name, { file }]): [string, string] => [name, file]),
    ['updateAgentAccount', 'utils/config-store.ts'],
  ];
  for (const [name, file] of declared) {
    const source = program.getSourceFile(join(SRC, file));
    const declaration = source?.statements.find(
      (statement): statement is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === name
    );
    expect(declaration, `${name} is declared in ${file}`).toBeDefined();
    if (declaration !== undefined) guarded.set(declaration, name);
  }
  const guardedName = (node: ts.Node): string | undefined => {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    for (const declaration of symbol?.declarations ?? []) {
      const name = guarded.get(declaration);
      if (name !== undefined) return name;
    }
    return undefined;
  };
  const isStoreModule = (node: ts.Expression): boolean => {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    return (symbol?.declarations ?? []).some(
      (declaration) => ts.isSourceFile(declaration) && storeFiles.has(declaration.fileName)
    );
  };
  /** Whether `node` derives from an account path: a call of one, or a local bound to one. */
  const derivesFromAccountPath = (node: ts.Node, seen = new Set<ts.Node>()): boolean => {
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isCallExpression(node)) {
      const name = guardedName(calleeName(node.expression) ?? node.expression);
      if (name !== undefined && (PATH_FUNCTIONS as readonly string[]).includes(name)) return true;
    }
    if (ts.isIdentifier(node)) {
      const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined &&
        derivesFromAccountPath(declaration.initializer, seen)
      ) {
        return true;
      }
    }
    return (
      ts.forEachChild(node, (child) => derivesFromAccountPath(child, seen) || undefined) ?? false
    );
  };

  const files: string[] = [];
  const references: Reference[] = [];
  const rawWrites: string[] = [];
  const unresolved: string[] = [];
  const casCalls: { site: string; namesExpect: boolean }[] = [];
  const inScope = program
    .getSourceFiles()
    .filter((file) => file.fileName.startsWith(SRC) || planted.includes(file.fileName));
  for (const file of inScope) {
    files.push(file.fileName);
    const visit = (node: ts.Node): void => {
      const reference =
        ts.isIdentifier(node) ||
        (ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent));
      if (reference && !isDeclarationName(node)) {
        const name = guardedName(node);
        if (name !== undefined && name in GUARDED) {
          references.push({ site: site(file, node), name, call: isCallee(node) });
        }
      }
      if (
        ts.isElementAccessExpression(node) &&
        !ts.isStringLiteralLike(node.argumentExpression) &&
        isStoreModule(node.expression)
      ) {
        unresolved.push(site(file, node));
      }
      if (ts.isCallExpression(node)) {
        const callee = calleeName(node.expression);
        const [path] = node.arguments;
        if (
          callee !== undefined &&
          RAW_WRITES.has(callee.text) &&
          path !== undefined &&
          derivesFromAccountPath(path)
        ) {
          rawWrites.push(`${site(file, node)} :: ${callee.text}`);
        }
        if (callee !== undefined && guardedName(callee) === 'updateAgentAccount') {
          const [write] = node.arguments;
          casCalls.push({
            site: site(file, node),
            namesExpect:
              write !== undefined &&
              ts.isObjectLiteralExpression(write) &&
              write.properties.some((property) => property.name?.getText() === 'expect'),
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { files, references, rawWrites, unresolved, casCalls };
}

/** The name a callee ends in: `f`, `ns.f`, `ns['f']`; `undefined` for a computed one. */
function calleeName(expression: ts.Expression): ts.Identifier | ts.StringLiteralLike | undefined {
  if (ts.isIdentifier(expression)) return expression;
  if (ts.isPropertyAccessExpression(expression)) return expression.name as ts.Identifier;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression)
  ) {
    return expression.argumentExpression;
  }
  return undefined;
}

/** Whether `node` is the name a call calls, in any of the forms of {@link calleeName}. */
function isCallee(node: ts.Node): boolean {
  const expression =
    (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) ||
    (ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node)
      ? node.parent
      : node;
  return ts.isCallExpression(expression.parent) && expression.parent.expression === expression;
}

/** A declaration's own name, or an import or export specifier: not a use. */
function isDeclarationName(node: ts.Node): boolean {
  const { parent } = node;
  return (
    (ts.isFunctionDeclaration(parent) && parent.name === node) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent)
  );
}

/** The named function (declaration, method, or a function bound to a const) that encloses `node`. */
function enclosingName(node: ts.Node): string {
  for (
    let current: ts.Node | undefined = node.parent;
    current !== undefined;
    current = current.parent
  ) {
    if (
      (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) &&
      current.name !== undefined
    ) {
      return current.name.getText();
    }
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      ts.isVariableDeclaration(current.parent) &&
      ts.isIdentifier(current.parent.name) &&
      ts.isSourceFile(current.parent.parent.parent.parent)
    ) {
      return current.parent.name.text;
    }
  }
  return '(module)';
}

/** What the sweep refuses in `result`: one line per violation. */
function violations(result: SweepResult): string[] {
  return [
    ...result.references
      .filter(({ name, site, call }) => !call || !(GUARDED[name]?.callers ?? []).includes(site))
      .map(({ name, site, call }) => `${name} ${call ? 'called' : 'referenced'} from ${site}`),
    ...result.rawWrites
      .filter((write) => !RAW_WRITES_ALLOWED.includes(write))
      .map((write) => `raw write of an account path: ${write}`),
    ...result.unresolved.map((at) => `computed member of a store module: ${at}`),
    ...result.casCalls
      .filter(({ namesExpect }) => !namesExpect)
      .map(({ site }) => `updateAgentAccount without expect: ${site}`),
  ];
}

describe('AS-89, AS-92: the sweep over the CLI source', () => {
  let result: SweepResult;
  beforeAll(() => {
    result = sweep();
  }, 60_000);

  it('reads the source and resolves each guarded function where it is used (vacuity control)', () => {
    expect(result.files.length).toBe(sourceFiles().length);
    expect(result.files.length).toBeGreaterThan(40);
    const calledFrom = (name: string): string[] =>
      [
        ...new Set(result.references.filter((ref) => ref.name === name).map((ref) => ref.site)),
      ].sort();
    // Every allowlisted caller is found: an entry that no longer calls is dropped from the list.
    for (const [name, { callers }] of Object.entries(GUARDED)) {
      expect(calledFrom(name), name).toEqual([...callers].sort());
    }
    expect([...new Set(result.rawWrites)].sort()).toEqual([...RAW_WRITES_ALLOWED].sort());
    // signup (4), the key requests (4), the key store: at least these.
    expect(result.casCalls.length).toBeGreaterThanOrEqual(8);
  });

  it('finds no write of an account file outside the compare-and-swap store', () => {
    expect(violations(result)).toEqual([]);
  });

  it('refuses each planted bypass, in every form a call can take (mutation control)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kash-cli-cas-sweep-'));
    const store = JSON.stringify(join(SRC, 'utils', 'agent-account-store.js'));
    const configStore = JSON.stringify(join(SRC, 'utils', 'config-store.js'));
    const secureWrite = JSON.stringify(join(SRC, 'utils', 'secure-write.js'));
    const plants: Record<string, string> = {
      'namespace.ts': `import * as store from ${store};\nexport async function bypass(): Promise<void> { await store.writeAgentAccount('c', 'p', { state: {}, generation: 0 }, {}); }`,
      'element.ts': `import * as store from ${store};\nexport async function bypass(): Promise<void> { await store['removeAgentAccount']('c', 'p'); }`,
      'computed.ts': `import * as store from ${store};\nconst name = 'removeAgentAccount' as const;\nexport async function bypass(): Promise<void> { await store[name]('c', 'p'); }`,
      'renamed.ts': `import { withAgentAccountLock as lock } from ${store};\nexport async function bypass(): Promise<void> { await lock('c', 'p', async () => undefined); }`,
      'value.ts': `import { writeAgentAccount } from ${store};\nexport const writers = [writeAgentAccount];`,
      'raw.ts': `import { agentAccountFile } from ${store};\nimport { writeFileAtomic } from ${secureWrite};\nexport async function bypass(): Promise<void> { await writeFileAtomic(agentAccountFile('c', 'p'), '{}'); }`,
      'tainted.ts': `import { unlink } from 'node:fs/promises';\nimport { agentAccountDir } from ${store};\nimport { join } from 'node:path';\nexport async function bypass(): Promise<void> { const dir = agentAccountDir('c'); await unlink(join(dir, 'p.json')); }`,
      'no-expect.ts': `import { updateAgentAccount as cas, type AgentAccountWrite } from ${configStore};\nexport async function bypass(write: AgentAccountWrite): Promise<void> { await cas(write); }`,
    };
    const expected: Record<string, string> = {
      'namespace.ts': 'writeAgentAccount called from namespace.ts :: bypass',
      'element.ts': 'removeAgentAccount called from element.ts :: bypass',
      'computed.ts': 'computed member of a store module: computed.ts :: bypass',
      'renamed.ts': 'withAgentAccountLock called from renamed.ts :: bypass',
      'value.ts': 'writeAgentAccount referenced from value.ts :: (module)',
      'raw.ts': 'raw write of an account path: raw.ts :: bypass :: writeFileAtomic',
      'tainted.ts': 'raw write of an account path: tainted.ts :: bypass :: unlink',
      'no-expect.ts': 'updateAgentAccount without expect: no-expect.ts :: bypass',
    };
    const paths = Object.entries(plants).map(([name, text]) => {
      const path = join(dir, name);
      writeFileSync(path, text);
      return path;
    });

    const found = violations(sweep(paths));

    for (const [name, line] of Object.entries(expected)) {
      expect(found, name).toContain(line);
    }
    // The planted path functions are refused too: a caller outside the list.
    expect(found).toContain('agentAccountFile called from raw.ts :: bypass');
    expect(found).toContain('agentAccountDir called from tainted.ts :: bypass');
  }, 60_000);
});
