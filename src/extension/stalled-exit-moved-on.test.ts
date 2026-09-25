import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A RUN WHOSE TASK MOVED ON IS NOT A RUN THAT DID NOTHING. The lane stops its worker the moment the
 * task leaves the held state, and that signal can land while the worker's own `complete` is still
 * finishing — so the run comes back with a footprint that reads as nothing done, on a task that is
 * already `validating`. MEASURED 2026-09-26 on task:94qwi772pi7eo743nfxa: a judge was spawned, and
 * only afterwards did the log say `supervisor stands down … it changed state while the run was
 * being judged`. The pin is on the ORDER: the tracker is asked first, before anything is counted
 * or any judge is asked.
 */
const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');
const fn = host.slice(
  host.indexOf('async function ruleOnStalledExit'),
  host.indexOf('async function stillHeld'),
);

describe('an empty run on a task that already left the lane', () => {
  const guard = 'if (taskId && !(await stillHeld(s, taskId, opts.held))) {';

  it('asks the tracker for the task state first', () => {
    expect(fn).toContain(guard);
  });

  it('stands down before counting the run or asking the judge', () => {
    const at = fn.indexOf(guard);
    expect(at).toBeGreaterThan(-1);
    expect(fn.indexOf('exitStreak.set(key, attempt)')).toBeGreaterThan(at);
    expect(fn.indexOf('await ruleOnExit(')).toBeGreaterThan(at);
    const standDown = fn.slice(at, fn.indexOf('exitStreak.set(key, attempt)'));
    expect(standDown).toContain("return 'retry';");
    expect(standDown).toContain('clearExitStreak(s, lane, opts.subject);');
  });

  it('holds each lane to its own state', () => {
    expect(host).toMatch(/lane: 'task',[\s\S]*?held: 'in_progress',/);
    expect(host).toMatch(/held: 'validating',/);
  });
});
