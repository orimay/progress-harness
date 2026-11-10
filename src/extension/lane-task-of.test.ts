import { describe, expect, it } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { laneTaskOf } from './task-supervisor.ts';

const rec = (o: Partial<TaskRecord>): TaskRecord => ({ id: 'task:x', tags: [], acs: [], ...o }) as unknown as TaskRecord;

describe('laneTaskOf', () => {
  it('maps own run checks to proofs and parent subtask coverage to covers', () => {
    const child = rec({
      id: 'task:c' as never,
      parent: 'task:p' as never,
      acs: ['a', 'b', 'c'],
      ac_checks: [
        { ac: 1, checked: 'npx vitest run src/engine/lane-pool.test.ts', result: '5 passed', reachedFrom: 'src/extension/index.ts → createTaskSupervisor' },
        { ac: 2, checked: 'read src/x.ts:1-5', result: 'ok', exception: 2 },
        { ac: 3, checked: 'looked', result: 'fine', judgement: 'wording' },
      ],
    });
    const parent = rec({
      id: 'task:p' as never,
      acs: ['P1', 'P2', 'P3'],
      ac_checks: [
        { ac: 1, checked: 'by c', result: 'x', subtask: 'task:c' },
        { ac: 2, checked: 'by other', result: 'x', subtask: 'task:o' },
        { ac: 3, checked: 'by c', result: 'x', subtask: 'c' },
      ],
    });
    const t = laneTaskOf(child, parent);
    expect(t.id).toBe('task:c');
    expect(t.parent).toBe('task:p');
    expect(t.covers).toEqual([{ ac: 1, text: 'P1' }, { ac: 3, text: 'P3' }]);
    expect(t.proofs).toHaveLength(3);
    expect(t.proofs![0]).toEqual({
      ac: 1,
      check: 'npx vitest run src/engine/lane-pool.test.ts',
      files: ['src/engine/lane-pool.test.ts', 'src/extension/index.ts'],
    });
    // A read or a judgement is no rerunnable check: a touched AC then blocks.
    expect(t.proofs![1]).toEqual({ ac: 2, files: ['src/x.ts'] });
    expect(t.proofs![2].check).toBeUndefined();
  });

  it('no verification records: no proofs, no covers', () => {
    const t = laneTaskOf(rec({ acs: ['a'] }));
    expect(t.proofs).toBeUndefined();
    expect(t.covers).toBeUndefined();
  });
});
