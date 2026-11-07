import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * `{"page":"complete"}` EXECUTES its `check` under a hard 600s ceiling, and guide-cli's own suite
 * is well past it — 733s across 54 files, measured 2026-09-20 (task 8mtljl5n0rwrb8h09h6n). So the
 * run cannot BE the check at any declarable `timeoutMs`, and the help topic used to claim the
 * opposite ("this repo's own whole-package suite fits inside it") while offering only "narrowing
 * the check to fit the clock". Together those sent a worker toward the exact failure this topic
 * exists to prevent: a completion that reads as verified behind a check that ran a fraction of
 * the suite.
 *
 * The supported route is to run the suite off the clock and have the check judge the captured log,
 * which is only worth anything because the judge refuses a STALE log (a source file newer than it)
 * and, under `--full`, a PARTIAL one. This pins that the topic says so.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const root = mkdtempSync(join(tmpdir(), 'harness-complete-help-root-'));
mkdirSync(join(root, '.guide'), { recursive: true });

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function completeHelp() {
  const result = spawnSync('bun', [CLI, 'step', JSON.stringify({ help: 'complete' })], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: root },
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

describe('help complete: a suite past the check ceiling', () => {
  it(
    'names the verify-a-captured-log route, and what makes it worth anything',
    () => {
      const { code, stdout, stderr } = completeHelp();
      expect(stderr).toBe('');
      expect(code).toBe(0);

      expect(stdout).toContain('judge log in milliseconds');
      // Which judge is the project's to say; the harness names no script of its own author's
      // (user ruling, 2026-09-28).
      expect(stdout).toContain('CLAUDE.md / AGENTS.md');
      expect(stdout).not.toMatch(/scripts\/|test-strict/);
      // Not just the command: the two refusals, or the route reads like a way to skip the suite.
      expect(stdout).toContain('NEWER');
      expect(stdout).toContain('fewer files');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'no longer claims the whole-package suite fits inside the budget',
    () => {
      const { stdout } = completeHelp();
      expect(stdout).not.toContain('whole-package suite fits inside it');
      // No ceiling exists any more: help says so and names none.
      expect(stdout).toContain('No time cap');
      expect(stdout).not.toContain(String(600_000));
      expect(stdout).toContain('timeout 240 sh -c "while kill -0 <pid> 2>/dev/null; do sleep 5; done"; tail -5 /tmp/complete.log');
    },
    TEST_TIMEOUT_MS,
  );
});
