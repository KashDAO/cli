/**
 * `text` with every printed command cut down to its words: without the
 * profile, file, host, account and key that `nextCommand` adds. For a test
 * about which command is advised. Which key it acts on is pinned by
 * `tests/unit/utils/next-command.test.ts` and
 * `tests/component/printed-commands.test.ts`.
 */
export function bareCommands(text: string | undefined): string {
  return (text ?? '').replace(
    /kash(?: --(?:profile|config|base-url|account|key-from) (?:'[^']*'|\S+))*/gu,
    'kash'
  );
}
