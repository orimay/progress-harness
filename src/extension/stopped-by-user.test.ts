import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE JUDGE STAYS OUT OF A STOP THE USER ORDERED. USER RULING, 2026-09-22: "the judge must not step
 * in if I force-stopped all the lanes."
 *
 * A worker SIGTERMed by "Stop workers" leaves the same empty footprint as a run that went nowhere,
 * so without a guard the stop itself produces a ruling about the task — a handoff note, a split, or
 * a question parked on a row the user only wanted left alone. The pin here is on the MECHANISM and
 * its ORDER: the guard sits inside the empty-footprint branch, ahead of the refusal read and ahead
 * of `ruleOnStalledExit`, in both lanes that have a judge.
 */
const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');

describe('a run that came back empty after a hand stop', () => {
  it('is caught in both lanes that have a judge', () => {
    expect(host).toContain("if (stoppedByUser(s, 'task', taskId)) return TaskSpawn.skipped;");
    expect(host).toContain("if (stoppedByUser(s, 'validate', taskId)) return ValidateSpawn.skipped;");
  });

  it('is caught BEFORE the judge is asked, in both lanes', () => {
    for (const guard of [
      "if (stoppedByUser(s, 'task', taskId))",
      "if (stoppedByUser(s, 'validate', taskId))",
    ]) {
      const at = host.indexOf(guard);
      expect(at).toBeGreaterThan(-1);
      const judgeAt = host.indexOf('const ruled = await ruleOnStalledExit', at);
      expect(judgeAt).toBeGreaterThan(at);
    }
  });

  it('reads the pause switch itself, which "Stop workers" sets before it signals anything', () => {
    const fn = host.slice(
      host.indexOf('function stoppedByUser'),
      host.indexOf('function stoppedByUser') + 600,
    );
    expect(fn).toContain('if (!s.paused) return false;');
    // `stopWorkersNow` pauses FIRST and only then signals, which is what makes one flag enough.
    const stop = host.slice(
      host.indexOf('async function stopWorkersNow'),
      host.indexOf('stopAllWorkers({}, s.root)'),
    );
    expect(stop).toContain('await applyPaused(s, true);');
  });

  it('claims nothing about the task: no streak bookkeeping, no tracker write', () => {
    const fn = host.slice(
      host.indexOf('function stoppedByUser'),
      host.indexOf('function reportModelRefusal'),
    );
    expect(fn).not.toContain('clearExitStreak');
    expect(fn).not.toContain('bumpExitStreak');
    expect(fn).not.toContain('setTaskState');
    expect(fn).not.toContain('ruleOnStalledExit');
  });

  it('says out loud that it stayed out, so a stopped lane is not a silent lane', () => {
    expect(host).toContain('AFTER you stopped the lanes');
  });
});
