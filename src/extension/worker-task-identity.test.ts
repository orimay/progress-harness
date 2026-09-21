/**
 * WHICH TASK A WORKER ROW NAMES — and where that fact is allowed to come from.
 *
 * USER REPORT, 2026-09-19: the task lane row named `midflight000000000001`, a task that exists in
 * no tracker on this machine — it is a fixture id inside a guide-cli TEST. The worker was running
 * that suite; its `guide` calls against the suite's throwaway tracker went into the same tee'd step
 * log the host reads, and the row adopted the first task id it found there, over the id the harness
 * had dispatched it with.
 *
 * USER REPORT, 2026-09-20: the triage row and the task row carried the SAME subject. Triage is
 * dispatched on a message, never a task, so the dispatched id was always undefined for it and the
 * step-log fallback handed its row the task it had just filed — the very task the other lane was
 * working.
 *
 * The rule is one function, `rowTaskId`, so this reads it rather than reading the source text.
 */
import { describe, expect, it } from 'vitest';
import { rowTaskId } from './harness.ts';

describe('the task a worker row is on', () => {
  it('prefers the id the harness dispatched over anything the step log says', () => {
    expect(rowTaskId('task', 'realtask01', 'midflight000000000001')).toBe('realtask01');
    expect(rowTaskId('validate', 'realtask01', 'midflight000000000001')).toBe('realtask01');
  });

  it('still learns the task from the worker when the dispatch named none', () => {
    // The `next` pool case: `runWorker` is called with `taskId: undefined` and the worker's own
    // `start` call is the only source there is.
    expect(rowTaskId('task', undefined, 'picked0001')).toBe('picked0001');
  });

  it('leaves a row with no task when neither source has one', () => {
    expect(rowTaskId('task', undefined, undefined)).toBeUndefined();
  });

  it('never puts a task on the triage row — it is on a message', () => {
    // The task triage just filed, arriving on its own step line. Adopting it made two lanes print
    // one subject.
    expect(rowTaskId('triage', undefined, 'justfiled1')).toBeUndefined();
    // Even a dispatched id (which triage never gets) must not turn that row into a task row.
    expect(rowTaskId('triage', 'somehow0001', 'justfiled1')).toBeUndefined();
  });
});
