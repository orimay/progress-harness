import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE VALIDATOR IS TOLD WHAT ITS VERDICT NEEDS, AND CANNOT INSTALL A BUILD. Measured 2026-10-03
 * (msg 6iav0l36): 4 of 5 validator completions were refused for a missing "check" and then for
 * missing per-criterion results, one validator ran `npm run build` (which syncs the installed
 * extension), and one passed a task over a failing test it called a flake. The brief is built
 * inside `harness.ts`, which imports `vscode`, so the brief is read from source (same shape as
 * `park-brief.test.ts`); the refusals are proved where they run — `sync-installed.mjs` here, the
 * flake gate in `src/tracker/validator-verdict.test.ts`.
 */
const harness = readFileSync(join(import.meta.dirname, 'harness.ts'), 'utf8');
const validateTail =
  /role === 'validate'\n\s+\? \[([\s\S]*?)\]\.join\('\\n'\)/.exec(harness)?.[1] ?? '';

describe('the validate brief', () => {
  it('says complete needs evidence, a check and one acChecks entry per criterion', () => {
    expect(validateTail).toContain('Completion REQUIRES all three, else refused');
    expect(validateTail).toContain('"check" (shell cmd, exit 0 = done');
    expect(validateTail).toContain('"acChecks" — ONE entry per criterion');
    expect(validateTail).toContain(
      '{"page":"complete","task":"<id>","evidence":"<what you verified>","check":"<cmd>","request":"<asked → what delivery does for it>","guides":["<product>"],"acChecks":[{"ac":1,"checked":"<cmd run / file+lines read>","result":"<what it showed>","reachedFrom":"<openable start → path to the new work>","accepted":"<did from user seat → saw>","acceptedBy":"run"}]}',
    );
  });

  it('forbids the build that syncs the installed extension', () => {
    expect(validateTail).toContain('noInstallBuildRule(),');
  });

  it('allows "flake" only with a logged [finding] reason', () => {
    expect(validateTail).toContain('Call it flake ONLY with reason logged first');
    expect(validateTail).toContain('[finding] flake: <test>');
  });
});

describe('sync-installed under a validator', () => {
  it('refuses, and copies nothing into the installed extension', () => {
    const home = mkdtempSync(join(tmpdir(), 'harness-sync-validator-'));
    const installed = join(home, '.vscode', 'extensions', 'local.progress-harness-0.1.0');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'package.json'), '{}');
    const script = join(import.meta.dirname, '..', '..', 'scripts', 'sync-installed.mjs');
    const run = spawnSync(process.execPath, [script], {
      env: { ...process.env, HOME: home, HARNESS_WORKER: 'validate' },
      encoding: 'utf8',
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('refused — a validator does not sync the installed extension');
    expect(existsSync(join(installed, 'dist'))).toBe(false);
    expect(readFileSync(join(installed, 'package.json'), 'utf8')).toBe('{}');
  });
});

describe('the validate brief on acChecks proof', () => {
  it('says each checked is one branch copied verbatim from check, all chained with &&', () => {
    expect(validateTail).toContain('each "checked" = one command copied verbatim from "check"');
    expect(validateTail).toContain('"check" chains them all with `&&`');
  });
});
