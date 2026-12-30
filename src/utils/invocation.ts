/**
 * The command line of a running command, rebuilt from what Commander parsed,
 * so an error can print the exact command that repeats it.
 */

import type { Command, Option } from 'commander';

/** Quote a word for a POSIX shell, only when it needs it. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_\-:.,/@%+=]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The words of `cmd` as it was run, without `kash`: its path, `args`, then every option
 * given on the command line but those in `drop` (attribute names). Pass
 * `args` when an argument of the command can hold a secret.
 */
export function commandLine(
  cmd: Command,
  {
    args = cmd.args,
    drop = [],
  }: { readonly args?: readonly string[]; readonly drop?: readonly string[] } = {}
): string[] {
  const path: string[] = [];
  const options: string[] = [];
  for (let c: Command | null = cmd; c !== null; c = c.parent) {
    if (c.parent !== null) path.unshift(c.name());
    for (const option of c.options) {
      if (!drop.includes(option.attributeName())) options.push(...optionWords(c, option));
    }
  }
  return [...path, ...args, ...options];
}

function optionWords(cmd: Command, option: Option): string[] {
  const name = option.attributeName();
  const flag = option.long ?? option.short;
  if (flag === undefined || flag === null || cmd.getOptionValueSource(name) !== 'cli') return [];
  const value: unknown = cmd.getOptionValue(name);
  if (typeof value === 'boolean') return value === option.negate ? [] : [flag];
  return option.negate ? [] : [flag, String(value)];
}
