import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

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
const SPAWN_TIMEOUT_MS = 25_000;
const TEST_TIMEOUT_MS = 30_000;

const root = mkdtempSync(join(tmpdir(), 'harness-complete-help-root-'));
mkdirSync(join(root, '.guide'), { recursive: true });

// A LIVE transcript pointer, so this root represents a normally configured project. Without

// one every run warns on stderr that the sweep has nothing to read — true of an empty

// fixture, and nothing to do with what is under test here, but it would make `stderr`

// non-empty in every case below. The file it points at is empty on purpose: the sweep reads

// it and finds nothing. Where that warning belongs is pinned by note-page-and-help.test.ts.

const transcript = join(root, 'transcript.jsonl');

writeFileSync(transcript, '');

writeFileSync(join(root, '.guide', 'main-transcript'), `${transcript}\n`);
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function completeHelp() {
  const result = spawnSync('bun', [CLI, 'step', JSON.stringify({ help: 'complete' })], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_PROJECT_ROOT: root },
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

      expect(stdout).toContain(
        'vscode-ext/progress-harness/scripts/test-strict.sh --verdict-only',
      );
      expect(stdout).toContain('--full');
      // The judge it names must be one that survives guide-cli's deletion (coiceoh2r50n8qtu152p).
      expect(stdout).not.toContain('packages/guide-cli');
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
      // The ceiling is still stated — the route is an alternative to it, not a replacement.
      expect(stdout).toContain('600000');
    },
    TEST_TIMEOUT_MS,
  );
});
