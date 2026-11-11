import { describe, expect, it } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { laneTaskOf } from './task-supervisor.ts';

const task = (o: Record<string, unknown>): TaskRecord => o as unknown as TaskRecord;

describe('lane task carries covers and proofs from verification records', () => {
  const parent = task({
    id: 'task:p',
    acs: ['parent one', 'parent two', 'parent three'],
    ac_checks: [
      { ac: 1, checked: 'x', result: 'y', subtask: 'task:c' },
      { ac: 2, checked: 'x', result: 'y', subtask: 'other' },
      { ac: 3, checked: 'x', result: 'y', subtask: 'c' },
    ],
  });
  const child = task({
    id: 'task:c',
    parent: 'task:p' as never,
    acs: ['a', 'b', 'c'],
    ac_checks: [
      { ac: 1, checked: 'npx vitest run src/a/b.test.ts', result: 'ok', reachedFrom: 'src/a/main.ts' },
      { ac: 2, checked: 'read src/x.ts:1-5', result: 'ok', exception: 2 },
      { ac: 3, checked: 'look at panel', result: 'ok', judgement: 'visual' },
    ],
  });

  it('covers lists only the parent ACs recorded as carried by this child', () => {
    expect(laneTaskOf(child, parent).covers).toEqual([
      { ac: 1, text: 'parent one' },
      { ac: 3, text: 'parent three' },
    ]);
  });

  it('proofs keep a rerunnable check, drop it for reads and judgements, collect paths', () => {
    expect(laneTaskOf(child, parent).proofs).toEqual([
      { ac: 1, check: 'npx vitest run src/a/b.test.ts', files: ['src/a/b.test.ts', 'src/a/main.ts'] },
      { ac: 2, files: ['src/x.ts'] },
      { ac: 3, files: [] },
    ]);
  });

  it('no records: neither field is set', () => {
    const t = laneTaskOf(task({ id: 'task:z', acs: [] }));
    expect(t.covers).toBeUndefined();
    expect(t.proofs).toBeUndefined();
  });
});
