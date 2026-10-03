import * as cp from 'node:child_process';
import { getPriority, setPriority } from 'node:os';
import { promisify } from 'node:util';

/**
 * EVERY PROCESS THE HARNESS STARTS RUNS NICED, so workers, checks and their tool shells never
 * compete with the user's own work for CPU. Import process spawning from here, never from
 * `node:child_process`: these are the same functions with the same signatures.
 *
 * Async starts are reniced by pid the moment `spawn` returns — the program has exec'd by then, and
 * whatever it starts later inherits the value. Running them through `nice` instead would turn a
 * missing binary from the `ENOENT` error callers report into a plain exit 127. Sync starts cannot be
 * reniced from outside while they block, so on POSIX they run through `nice`, which execs the
 * command in place: same pid, same command line. Windows has no `nice`; there `setPriority` maps
 * the value onto its below-normal class, which only the async path reaches.
 */
export const HARNESS_NICE = 10;

const POSIX = process.platform !== 'win32';

function lower<T extends cp.ChildProcess>(child: T): T {
  try {
    if (child.pid) setPriority(child.pid, Math.max(getPriority(child.pid), HARNESS_NICE));
  } catch {
    // Exited already, or the OS refused — the process still runs, just at the old priority.
  }
  return child;
}

/** `nice`'s argument is an increment: this one lands on `HARNESS_NICE`, or stays where an already
 *  niced host is. */
const increment = (): string => String(Math.max(0, HARNESS_NICE - getPriority()));

/** `[file, args]` run through `nice` on POSIX; a shell command string becomes `sh -c` under it. */
function niced(file: string, args: readonly string[], shell?: boolean | string): [string, string[]] {
  if (!POSIX) return [file, [...args]];
  if (shell) {
    const sh = typeof shell === 'string' ? shell : '/bin/sh';
    return ['nice', ['-n', increment(), sh, '-c', [file, ...args].join(' ')]];
  }
  return ['nice', ['-n', increment(), file, ...args]];
}

/** Splits node's `(file, args?, options?)` overloads into their parts. */
function parts(rest: unknown[]): [string[], Record<string, unknown> | undefined, unknown[]] {
  const args = Array.isArray(rest[0]) ? (rest.shift() as string[]) : [];
  const opts =
    rest[0] && typeof rest[0] === 'object' ? (rest.shift() as Record<string, unknown>) : undefined;
  return [args, opts, rest];
}

export const spawn = ((...a: Parameters<typeof cp.spawn>) =>
  lower((cp.spawn as (...x: unknown[]) => cp.ChildProcess)(...a))) as typeof cp.spawn;

const promisedExecFile = promisify(cp.execFile);

export const execFile = Object.assign(
  (...a: unknown[]) => lower((cp.execFile as (...x: unknown[]) => cp.ChildProcess)(...a)),
  {
    // `promisify(execFile)` resolves `{ stdout, stderr }` only through this hook, which node's own
    // execFile carries; the promise's `child` is the process to renice.
    [promisify.custom]: (...a: unknown[]) => {
      const p = (promisedExecFile as (...x: unknown[]) => Promise<unknown> & { child: cp.ChildProcess })(...a);
      lower(p.child);
      return p;
    },
  },
) as unknown as typeof cp.execFile;

export const spawnSync = ((file: string, ...rest: unknown[]) => {
  const [args, opts, tail] = parts(rest);
  const shell = opts?.shell as boolean | string | undefined;
  const [f, x] = niced(file, args, shell);
  return (cp.spawnSync as (...y: unknown[]) => unknown)(f, x, { ...opts, shell: POSIX ? false : shell }, ...tail);
}) as typeof cp.spawnSync;

export const execFileSync = ((file: string, ...rest: unknown[]) => {
  const [args, opts, tail] = parts(rest);
  const shell = opts?.shell as boolean | string | undefined;
  const [f, x] = niced(file, args, shell);
  return (cp.execFileSync as (...y: unknown[]) => unknown)(f, x, { ...opts, shell: POSIX ? false : shell }, ...tail);
}) as typeof cp.execFileSync;

export const execSync = ((command: string, opts?: cp.ExecSyncOptions) => {
  if (!POSIX) return cp.execSync(command, opts);
  const shell = typeof opts?.shell === 'string' ? opts.shell : '/bin/sh';
  return cp.execFileSync('nice', ['-n', increment(), shell, '-c', command], opts);
}) as typeof cp.execSync;

export type { ChildProcess } from 'node:child_process';
