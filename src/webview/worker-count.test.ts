import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { workerTally, workersRunningText } from './worker-count.ts';

const text = (input: Parameters<typeof workerTally>[0]) => workersRunningText(workerTally(input));

describe('workerTally', () => {
  it('splits the registry claims into this window’s and the other session’s', () => {
    expect(workerTally({ workersAlive: 2, foreignWorkers: 1, rowsAlive: 1 })).toEqual({
      here: 1,
      foreign: 1,
      total: 2,
    });
  });

  it('trusts an agent row the registry did not count — a green row is a running worker', () => {
    expect(workerTally({ workersAlive: 0, foreignWorkers: 0, rowsAlive: 1 })).toEqual({
      here: 1,
      foreign: 0,
      total: 1,
    });
  });

  it('reads an unread lane as nothing running rather than a negative count', () => {
    expect(workerTally({ rowsAlive: 0 })).toEqual({ here: 0, foreign: 0, total: 0 });
  });
});

describe('the sentence the status line prints', () => {
  it('says ONE number, and says whose the workers are when they are not all ours', () => {
    // The reported disagreement: the panel said "1 worker is running" over "Stop 2 workers now".
    expect(text({ workersAlive: 2, foreignWorkers: 1, rowsAlive: 1 })).toBe(
      '2 workers running — 1 here, 1 in another session',
    );
  });

  it('does not claim a lane here when every worker belongs to another session', () => {
    expect(text({ workersAlive: 1, foreignWorkers: 1, rowsAlive: 0 })).toBe(
      '1 worker running in another session — none here',
    );
  });

  it('keeps the plain sentence when every worker is ours', () => {
    expect(text({ workersAlive: 1, foreignWorkers: 0, rowsAlive: 1 })).toBe('1 worker is running');
    expect(text({ workersAlive: 2, foreignWorkers: 0, rowsAlive: 2 })).toBe(
      '2 workers are running',
    );
  });
});

describe('the panel counts from that one place', () => {
  const src = readFileSync(resolve(import.meta.dirname, 'components/RightNowPanel.vue'), 'utf8');

  it('has no second worker count of its own', () => {
    expect(src).toContain('workerTally({');
    expect(src).toContain('workersRunningText(tally.value)');
    // The old status-line count, which is what disagreed with the buttons.
    expect(src).not.toContain('const live = props.agents.filter(a => a.alive).length');
  });
});
