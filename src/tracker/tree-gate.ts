import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from '../shared/low-priority.ts';
import { SEED, type Vcs } from './recipes/seed.ts';

/**
 * Two mechanical gaps a builder's `complete` is refused for, so they are fixed in the same run
 * instead of costing a validator run. Measured in the validate lane audit (chwmwb8o86nc9tgm7x0n,
 * 2026-10-12): 3 of 15 real gaps validators caught were a failing typecheck or work left
 * uncommitted, and one more rejection was a false alarm of the same kind.
 */

/**
 * Files changed or added under `folder` and not committed, relative to it, by the recipe's
 * `vcs.uncommitted` operation. `null` when the recipe names no command or one fails: nothing to
 * commit with, nothing to refuse.
 */
export function uncommittedFiles(folder: string, vcs: Vcs = SEED.vcs): null | string[] {
  if (vcs.uncommitted.length === 0) return null;
  const outs: string[] = [];
  for (const [cmd, ...args] of vcs.uncommitted) {
    if (!cmd) return null;
    const r = spawnSync(cmd, args, { cwd: folder, encoding: 'utf8', env: { ...process.env, ...vcs.env } });
    if (r.error || r.status !== 0) return null;
    outs.push(r.stdout);
  }
  return outs
    .join('\n')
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
export function typecheckFailure(folder: string, timeoutMs?: number): null | TypecheckFailure {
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
