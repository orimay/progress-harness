import { describe, expect, it } from 'vitest';
import {
  clearOverloads,
  OVERLOAD_TRIES,
  overloadLine,
  readOverload,
  runOverloaded,
} from './api-overload.ts';
import { exitPrompt, type ExitFacts } from './supervisor.ts';

/**
 * A RUN THE API KILLED MID-WORK. Supervisor report 2026-10-24: a task run logged a finished test, a
 * fix, docs and green runs, then died on `API Error: 529 Overloaded`. Its footprint was `logged`,
 * so the judge was told it had "accomplished nothing". The strings are the Claude CLI's own.
 */
const ENDED_529 =
  'exited with code 1; stderr ended with:\nAPI Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';

/** The run as the lane gets it back: started, logged progress twice, then the API failed it. */
const run529 = {
  footprint: 'logged' as const,
  steps: [
    { page: 'start', task: 'task:a', exit: '0', at: '2026-10-24T00:01:00Z' },
    { page: 'progress', task: 'task:a', exit: '0', at: '2026-10-24T00:09:00Z' },
    { page: 'progress', task: 'task:a', exit: '0', at: '2026-10-24T00:21:00Z' },
  ],
  stdoutTail: '',
  ended: ENDED_529,
};

const WORK_LOG =
  'Work log:\n  - wrote rows.test, seen red: 3 failed\n  - fixed the floor, docs updated, 325 passed';

const exitOf = (over: Partial<ExitFacts> = {}): ExitFacts => ({
  role: 'task',
  footprint: run529.footprint,
  steps: run529.steps,
  stdoutTail: run529.stdoutTail,
  ended: run529.ended,
  runningMs: 1_300_000,
  attempt: 1,
  backend: 'claude',
  cwd: '/repo',
  taskView: `Work: task:a "the task"\n${WORK_LOG}`,
  ...over,
});

describe('runOverloaded — the CLI said the API was overloaded', () => {
  it('reads the 529 off stderr, and off stdout where `claude -p` prints its result', () => {
    expect(runOverloaded(run529)).toBe(true);
    expect(runOverloaded({ stdoutTail: 'API Error: 529 Overloaded', ended: 'exited with code 1; nothing on stderr' })).toBe(
      true,
    );
    expect(
      runOverloaded({ stdoutTail: '', ended: 'exited with code 1; stderr ended with:\n{"type":"error","error":{"type":"overloaded_error"}}' }),
    ).toBe(true);
  });

  it('is not fooled by other errors, a clean exit, or a worker quoting the words', () => {
    expect(runOverloaded({ stdoutTail: '', ended: 'exited with code 1; stderr ended with:\nAPI Error: 500 Internal' })).toBe(false);
    expect(runOverloaded({ stdoutTail: 'done', ended: 'exited with code 0; nothing on stderr' })).toBe(false);
    expect(runOverloaded({ stdoutTail: '' })).toBe(false);
    expect(runOverloaded({ stdoutTail: 'the task says a run died on API Error: 529 and was misjudged' })).toBe(false);
    expect(runOverloaded({ stdoutTail: 'API Error: 5290 nope' })).toBe(false);
  });
});

describe('a run that logs progress then dies on 529', () => {
  it('is retried after a pause, then — at the cap — becomes an infrastructure failure for the judge', () => {
    const key = 'task:test-retry';
    clearOverloads(key);
    const readings = Array.from({ length: OVERLOAD_TRIES }, () => readOverload(run529, key));
    // Every try short of the cap is a retry, with a pause before it.
    for (const reading of readings.slice(0, -1)) {
      expect(reading?.retry).toBe(true);
      expect(reading?.waitMs).toBeGreaterThan(0);
    }
    // The last is not retried: the judge rules on it, told it was the API.
    const last = readings.at(-1);
    expect(last?.retry).toBe(false);
    expect(last?.streak).toBe(OVERLOAD_TRIES);
    expect(OVERLOAD_TRIES).toBeGreaterThan(1);
    expect(OVERLOAD_TRIES).toBeLessThanOrEqual(5);
  });

  it('a run that got through resets the streak; a run that was not a 529 is not counted', () => {
    const key = 'task:test-reset';
    clearOverloads(key);
    expect(readOverload(run529, key)?.streak).toBe(1);
    expect(readOverload({ stdoutTail: '', ended: 'exited with code 0; nothing on stderr' }, key)).toBeUndefined();
    expect(readOverload(run529, key)?.streak).toBe(1);
  });

  it('tells the judge it was an infrastructure failure, not an empty run, and puts the work log in front of it', () => {
    const prompt = exitPrompt(exitOf({ overloaded: { streak: OVERLOAD_TRIES } }));
    expect(prompt).toContain('INFRASTRUCTURE FAILURE');
    expect(prompt).toContain('529');
    expect(prompt).not.toContain('accomplished nothing');
    expect(prompt).toContain('325 passed');
    // The progress calls it made are named as work, not as a plan.
    expect(prompt).toMatch(/2 `progress` (?:entries|calls)/);
  });

  it('an ordinary empty run still reads as one', () => {
    const prompt = exitPrompt(exitOf({ ended: 'exited with code 0; nothing on stderr' }));
    expect(prompt).toContain('accomplished nothing');
    expect(prompt).not.toContain('INFRASTRUCTURE FAILURE');
  });

  it('the lane line says retrying, then infrastructure failure', () => {
    expect(overloadLine({ lane: 'task', subject: 'abc', streak: 1 })).toMatch(/529.*retr/i);
    expect(overloadLine({ lane: 'task', subject: 'abc', streak: OVERLOAD_TRIES })).toContain('INFRASTRUCTURE FAILURE');
  });
});
