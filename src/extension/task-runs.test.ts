import { describe, expect, it } from 'vitest';
import type { ChainStepView } from '../shared/protocol.ts';
import { TaskRuns } from './task-runs.ts';

const trace = (profile: string): ChainStepView[] => [{ profile, model: 'm', state: 'running' } as ChainStepView];
const run = (taskId: string) => ({ assignment: { profile: { name: taskId }, model: 'm' } as never, taskId });

describe('TaskRuns — one slot per running task', () => {
  it('keeps two concurrent runs; the second does not overwrite the first', () => {
    const runs = new TaskRuns();
    const a = runs.start(run('task:a'), trace('pa'));
    const b = runs.start(run('task:b'), trace('pb'));
    expect(runs.all().map(r => r.taskId).sort()).toEqual(['task:a', 'task:b']);
    expect(runs.get('task:a')).toBe(a);
    expect(runs.get('task:b')).toBe(b);
    expect(runs.get('task:a')?.trace?.[0]?.profile).toBe('pa');
    expect(runs.latestTrace()?.[0]?.profile).toBe('pb');
  });

  it('ending one run leaves the other tracked, and its trace becomes the lane trace', () => {
    const runs = new TaskRuns();
    const a = runs.start(run('task:a'), trace('pa'));
    const b = runs.start(run('task:b'), trace('pb'));
    runs.end(b);
    expect(runs.all().map(r => r.taskId)).toEqual(['task:a']);
    expect(runs.latestTrace()?.[0]?.profile).toBe('pa');
    runs.end(a);
    expect(runs.all()).toEqual([]);
    expect(runs.latestTrace()).toBeUndefined();
  });

  it('a stale end (run replaced by a newer one on the same task) does not drop the newer run', () => {
    const runs = new TaskRuns();
    const old = runs.start(run('task:a'), trace('old'));
    const fresh = runs.start(run('task:a'), trace('new'));
    runs.end(old);
    expect(runs.get('task:a')).toBe(fresh);
    expect(runs.all()).toHaveLength(1);
  });

  it('unknown task id reads as nothing', () => {
    expect(new TaskRuns().get('task:none')).toBeUndefined();
  });
});
