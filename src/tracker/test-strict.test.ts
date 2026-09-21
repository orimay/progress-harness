import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Spec for `scripts/test-strict.sh` — the judge the `complete` help sends a worker to when the
 * suite is past the check ceiling, and therefore the thing standing between a captured log and a
 * completion. It has to refuse the logs that READ green without being a green whole-suite run.
 *
 * It lives beside the tracker because the tracker is its only caller: the help topic in `step.ts`
 * names it, and `gate.ts` explains why the budget cannot cover a live whole-suite run instead.
 *
 * Both guards read the tree next to the script (`$0/..`), so the subject here is a THROWAWAY
 * package with a `src/` of its own. Touching the real `src/` to age a log would dirty the working
 * tree, and the real file count would make the `--full` expectations drift every time a test file
 * is added.
 */

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'test-strict.sh');

/** Fixed mtimes, so nothing here depends on how fast the filesystem ticks. */
const PAST = 1_000;
const AFTER_THE_RUN = 3_000;
const RUN_FINISHED = 2_000;

const root = mkdtempSync(join(tmpdir(), 'harness-test-strict-'));
const script = join(root, 'scripts', 'test-strict.sh');
const srcFiles = ['a', 'b', 'c'].map(n => join(root, 'src', `${n}.test.ts`));

function judge(...args: string[]) {
  const result = spawnSync(script, args, { encoding: 'utf8' });
  return { code: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/** A log file holding `lines`, dated as if the run had finished after every source was written. */
function log(name: string, lines: string): string {
  const path = join(root, name);
  writeFileSync(path, lines);
  utimesSync(path, RUN_FINISHED, RUN_FINISHED);
  return path;
}

function greenSummary(files: number): string {
  return ` Test Files  ${files} passed (${files})\n      Tests  9 passed (9)\n`;
}

beforeAll(() => {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  cpSync(SCRIPT, script);
  for (const file of srcFiles) writeFileSync(file, 'export {}\n');
  for (const file of [script, ...srcFiles]) utimesSync(file, PAST, PAST);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('test-strict --verdict-only: what the log has to prove', () => {
  it('calls a green log green, and says so exactly once', () => {
    const { code, out } = judge('--verdict-only', log('green.log', greenSummary(3)));
    expect(code).toBe(0);
    expect(out).toContain('test-strict: OK - Test Files  3 passed (3)');
    expect(out.match(/test-strict: OK/g)).toHaveLength(1);
  });

  it('refuses a crash banner even under a green summary', () => {
    const { code, out } = judge(
      '--verdict-only',
      log('crash.log', `${greenSummary(3)}Segmentation fault: 11\n`),
    );
    expect(code).toBe(2);
    expect(out).toContain('crash banner');
    expect(out).not.toContain('test-strict: OK');
  });

  it('refuses a log with no summary line at all — the run never finished', () => {
    const { code, out } = judge('--verdict-only', log('aborted.log', 'collecting...\n'));
    expect(code).toBe(3);
    expect(out).toContain('the run did not finish');
  });

  it('refuses a filter that matched no test files, and names that as the cause', () => {
    const { code, out } = judge(
      '--verdict-only',
      log('nomatch.log', 'No test files found, exiting with code 1\n'),
    );
    expect(code).toBe(3);
    expect(out).toContain('matched NO test files');
  });

  it('refuses a summary reporting failures', () => {
    const { code, out } = judge(
      '--verdict-only',
      log('red.log', ' Test Files  1 failed | 2 passed (3)\n      Tests  3 failed | 6 passed (9)\n'),
    );
    expect(code).toBe(4);
    expect(out).toContain('3 failing test(s)');
  });

  it('refuses a missing log, and a third argument that is not --full', () => {
    expect(judge('--verdict-only').code).toBe(6);
    expect(judge('--verdict-only', join(root, 'no-such.log')).code).toBe(6);
    expect(judge('--verdict-only', log('usage.log', greenSummary(3)), '--fully').code).toBe(6);
  });
});

describe('test-strict --verdict-only: the log has to describe the CURRENT tree', () => {
  it('refuses a log a source file is newer than, naming the file, with the verdict last', () => {
    const path = log('stale.log', greenSummary(3));
    utimesSync(srcFiles[1] as string, AFTER_THE_RUN, AFTER_THE_RUN);
    const { code, out } = judge('--verdict-only', path);
    utimesSync(srcFiles[1] as string, PAST, PAST);

    expect(code).toBe(7);
    expect(out).toContain('the log is STALE');
    expect(out).toContain('b.test.ts');
    expect(out).not.toContain('test-strict: OK');
    // A piped `tail -1` must read as the failure, never as an OK printed above it.
    expect(out.trimEnd().split('\n').at(-1)).toContain('the log is STALE');
  });

  it('counts scripts/ as a source too — a fix to the judge invalidates the log', () => {
    const path = log('stale-script.log', greenSummary(3));
    utimesSync(script, AFTER_THE_RUN, AFTER_THE_RUN);
    const { code } = judge('--verdict-only', path);
    utimesSync(script, PAST, PAST);

    expect(code).toBe(7);
  });

  it('reports real failures ahead of staleness — "3 failed" beats "re-run it"', () => {
    const path = log(
      'stale-red.log',
      ' Test Files  1 failed | 2 passed (3)\n      Tests  3 failed | 6 passed (9)\n',
    );
    utimesSync(srcFiles[0] as string, AFTER_THE_RUN, AFTER_THE_RUN);
    const { code, out } = judge('--verdict-only', path);
    utimesSync(srcFiles[0] as string, PAST, PAST);

    expect(code).toBe(4);
    expect(out).toContain('3 failing test(s)');
  });
});

describe('test-strict --verdict-only --full: the log has to describe the WHOLE suite', () => {
  it('accepts a run covering every test file on disk', () => {
    const { code } = judge('--verdict-only', log('full.log', greenSummary(3)), '--full');
    expect(code).toBe(0);
  });

  it('refuses a run covering fewer files than src/ holds, and names both counts', () => {
    const { code, out } = judge('--verdict-only', log('partial.log', greenSummary(1)), '--full');
    expect(code).toBe(8);
    expect(out).toContain('PARTIAL run');
    expect(out).toContain('covers 1 file(s)');
    expect(out).toContain('src/ holds 3 test file(s)');
  });

  it('accepts that same partial log WITHOUT --full — it is a true verdict on what it ran', () => {
    const { code } = judge('--verdict-only', log('partial-ok.log', greenSummary(1)));
    expect(code).toBe(0);
  });
});
