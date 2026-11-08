import { execFile } from '../shared/low-priority.ts';
import { promisify } from 'node:util';
import { SEED, type Vcs } from '../tracker/recipes/seed.ts';

/**
 * A STOPPED RUN NAMES WHAT IT LEFT UNCOMMITTED. OBSERVED 2026-10-28, task b8obtg89j17ph375b3ad,
 * run bfc7f747: stopped mid-measurement, no closing log entry, and the working copy in core/client
 * still held edits to two shared test-setup files. The next worker had no way to know. When the
 * harness stops a worker, this entry goes into the task's work log, and `start` prints it first.
 */
export const STOPPED_DIRTY_MARK = '[stopped-dirty]';

const run = promisify(execFile);

/**
 * Files changed in the working copy under `root`, by the recipe's `vcs.dirtyFiles` operation.
 * Empty when clean, not a repository, or the recipe names no command.
 */
export async function dirtyFiles(root: string, vcs: Vcs = SEED.vcs): Promise<string[]> {
  const [cmd, ...args] = vcs.dirtyFiles;
  if (!cmd) return [];
  try {
    const { stdout } = await run(cmd, args, { cwd: root, timeout: 30_000, env: { ...process.env, ...vcs.env } });
    return stdout
      .split('\n')
      .filter(line => line.trim())
      .map(line => line.slice(3).split(' -> ').pop()!.trim());
  } catch {
    return [];
  }
}

/** The progress text for a stop that left files dirty; undefined when nothing is dirty. */
export async function stoppedDirtyEntry(root: string, how: string, vcs: Vcs = SEED.vcs): Promise<string | undefined> {
  const files = await dirtyFiles(root, vcs);
  if (files.length === 0) return undefined;
  return (
    `${STOPPED_DIRTY_MARK} The harness stopped the previous worker (${how}) with uncommitted changes in the working copy (\`${vcs.dirtyFiles.join(' ')}\`):\n` +
    files.map(f => `- \`${f}\``).join('\n') +
    '\nRead them before starting: keep and commit what belongs to this task, revert what is half-done.'
  );
}
