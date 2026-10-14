import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from '../shared/low-priority.ts';

/**
 * Two mechanical gaps a builder's `complete` is refused for, so they are fixed in the same run
 * instead of costing a validator run. Measured in the validate lane audit (chwmwb8o86nc9tgm7x0n,
 * 2026-10-12): 3 of 15 real gaps validators caught were a failing typecheck or work left
 * uncommitted, and one more rejection was a false alarm of the same kind.
 */

/**
 * Files changed or added under `folder` and not committed, relative to it. Asked of git, not jj: no
 * code path may lean on a tool only this machine has (user ruling 2026-09-28,
 * shared/portability.test.ts), and in a colocated jj repo git's HEAD is `@-`, so git lists exactly
 * what `jj status .` does. `null` when git does not answer: nothing to commit with, nothing to
 * refuse.
 */
export function uncommittedFiles(folder: string): null | string[] {
  const git = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: folder, encoding: 'utf8' });
    return r.error || r.status !== 0 ? null : r.stdout;
  };
  const tracked = git(['diff', '--name-only', '--relative', 'HEAD']);
  const untracked = git(['ls-files', '--others', '--exclude-standard']);
  if (tracked === null || untracked === null) return null;
  return `${tracked}\n${untracked}`
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '' && !l.startsWith('.guide/'));
}

export interface TypecheckFailure {
  exitCode: null | number;
  firstError: string;
}

/** Whether the folder declares a typecheck — a non-empty `typecheck` script in its own `package.json`. */
export function declaresTypecheck(folder: string): boolean {
  const pkgPath = join(folder, 'package.json');
  if (!existsSync(pkgPath)) return false;
  try {
    const script = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> })
      .scripts?.typecheck;
    return typeof script === 'string' && script.trim() !== '';
  } catch {
    return false;
  }
}

/**
 * Runs the folder's declared typecheck (`declaresTypecheck`) and returns the failure, or `null`
 * when it passes or the folder declares none.
 */
export function typecheckFailure(folder: string, timeoutMs: number): null | TypecheckFailure {
  if (!declaresTypecheck(folder)) return null;
  const r = spawnSync('npm', ['run', '--silent', 'typecheck'], {
    cwd: folder,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  if (r.status === 0) return null;
  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '');
  const firstError =
    out.find(l => /\berror\b/i.test(l)) ??
    out[0] ??
    (r.error ? r.error.message : '(no output)');
  return { exitCode: r.status, firstError };
}
