/**
 * WHICH TASK A WORKER ROW NAMES — and where that fact is allowed to come from.
 *
 * USER REPORT, 2026-09-19: the task lane row named `midflight000000000001`, a task that exists in
 * no tracker on this machine — it is a fixture id inside a guide-cli TEST. The worker was running
 * that suite; its `guide` calls against the suite's throwaway tracker went into the same tee'd step
 * log the host reads, and the row adopted the first task id it found there, over the id the harness
 * had dispatched it with.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const harness = readFileSync(join(__dirname, 'harness.ts'), 'utf8');

describe('the task a worker row is on', () => {
  it('prefers the id the harness dispatched over anything the step log says', () => {
    expect(harness).toContain('taskId: taskId ?? step.task');
    expect(harness).not.toContain('taskId: step.task ?? taskId');
  });

  it('still learns the task from the worker when the dispatch named none', () => {
    // The `next` pool case: `runWorker` is called with `taskId: undefined` and the worker's own
    // `start` call is the only source there is. `??` keeps that, and only that.
    expect(harness).toContain('taskId: undefined');
    expect(harness).toContain('step.task');
  });
});
