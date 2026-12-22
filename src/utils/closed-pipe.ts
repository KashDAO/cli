/**
 * What happens when whoever reads the output goes away.
 *
 * `kash markets list | head` closes the pipe early, and a command that only
 * reads has nothing more to say: it ends with 0. For any other command a lost
 * output is a lost result: the id that makes a repeat safe, a secret shown
 * once, or the word that a trade was placed. So it never ends with 0:
 *
 *   - 1 before it sent anything, and for a write that moves no money;
 *   - 3 (outcome unknown) once a request that moves money may have left.
 *
 * This module is loaded before the `--version` fast path: it imports nothing.
 */

/** The commands that change nothing and print nothing that cannot be read again. */
export const READ_COMMANDS: ReadonlySet<string> = new Set([
  'account events',
  'account show',
  'account usage',
  'auth status',
  'balance',
  'config profiles',
  'config show',
  'conversations list',
  'conversations messages',
  'conversations show',
  'deposits',
  'docs',
  'explain',
  'health',
  'keys list',
  'markets get',
  'markets list',
  'markets predictions',
  'portfolio positions',
  'portfolio show',
  'quote buy',
  'quote sell',
  'requests list',
  'requests quote',
  'requests show',
  'requests watch',
  'schema',
  'trace',
  'trade list',
  'trade status',
  'version',
  'webhooks list',
  'withdrawals get',
  'withdrawals list',
]);

/** Until a command runs there is only help, version and the introduction. */
let closedPipeStatus = 0;
let closedPipeNotice: string | undefined;

/**
 * Set the status this run ends with if its output is closed from now on, and
 * what to say on stderr then: what was made and never shown.
 */
export function setClosedPipeStatus(status: number, notice?: string): void {
  closedPipeStatus = status;
  closedPipeNotice = notice;
}

/** The status `command` (its path without `kash`) starts with. */
export function closedPipeStatusOf(command: string): number {
  return READ_COMMANDS.has(command) ? 0 : 1;
}

/**
 * End the run when stdout or stderr is closed. A closed pipe arrives either
 * as the stream's `error` event or, from a synchronous write, as an uncaught
 * exception. Any other write error is a real one and propagates.
 */
export function endRunOnClosedPipe(): void {
  const onError = (err: NodeJS.ErrnoException): void => {
    if (isClosedPipe(err)) endOnClosedPipe();
    throw err;
  };
  process.stdout.on('error', onError);
  process.stderr.on('error', onError);
  process.on('uncaughtException', onError);
}

/**
 * Write `text` and wait until the reader's end has taken it. The run ends
 * when nobody reads any more, so what follows only happens once it is shown.
 */
export async function show(stream: NodeJS.WriteStream, text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.write(text, (err) => {
      if (!err) return resolve();
      if (isClosedPipe(err)) endOnClosedPipe();
      reject(err);
    });
  });
}

function endOnClosedPipe(): never {
  if (closedPipeNotice !== undefined) process.stderr.write(`${closedPipeNotice}\n`);
  process.exit(closedPipeStatus);
}

function isClosedPipe(err: NodeJS.ErrnoException): boolean {
  return err.code === 'EPIPE' || err.code === 'EIO';
}
