import { execFile } from '../shared/low-priority.ts';
import { promisify } from 'node:util';

/**
 * A STOPPED RUN NAMES WHAT IT LEFT UNCOMMITTED. OBSERVED 2026-10-28, task b8obtg89j17ph375b3ad,
 * run bfc7f747: stopped mid-measurement, no closing log entry, and the working copy in core/client
 * still held edits to two shared test-setup files. The next worker had no way to know. When the
 * harness stops a worker, this entry goes into the task's work log, and `start` prints it first.
 */
export const STOPPED_DIRTY_MARK = '[stopped-dirty]';

const run = promisify(execFile);

/** Files changed in the working copy under `root`. Empty when clean or not a repository. */
export async function dirtyFiles(root: string): Promise<string[]> {
  try {
    const { stdout } = await run('git', ['status', '--porcelain', '--', '.'], {
      cwd: root,
      timeout: 30_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** The progress text for a stop that left files dirty; undefined when nothing is dirty. */
export async function stoppedDirtyEntry(root: string, how: string): Promise<string | undefined> {
  const files = await dirtyFiles(root);
  if (files.length === 0) return undefined;
  return (
    `${STOPPED_DIRTY_MARK} The harness stopped the previous worker (${how}) with uncommitted changes in the working copy (\`git status --porcelain\`):\n` +
    files.map(f => `- \`${f}\``).join('\n') +
    '\nRead them before starting: keep and commit what belongs to this task, revert what is half-done.'
  );
}
