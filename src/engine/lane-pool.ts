/**
 * Runs a queue of task workers on up to N lanes. More than one lane only when the project's
 * isolation recipe passes self-test (`laneCapacity`); then each worker runs in its own space made
 * by the recipe's `setup`, and its change goes back through `contribute` before `teardown`.
 * Without a passing recipe: one lane, in the real tree — exactly the old behaviour.
 *
 * Two tasks touching the same area never run at once. Area = the task's tags; an untagged task
 * counts as touching everything.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { laneCapacity, loadRecipe, runStep } from './isolation-recipe.ts';

export interface LaneTask {
  id: string;
  tags: string[];
}

export interface LaneResult {
  id: string;
  cwd: string;
  /** Present when a space's change could not land on the source: the paths `conflict` printed. */
  conflict?: string;
  /** Times the task was put back on the queue after its change could not land. */
  requeued?: number;
}

export interface RunLanesOptions {
  projectDir: string;
  wanted: number;
  tasks: LaneTask[];
  spawn: (task: LaneTask, cwd: string) => Promise<void>;
  /** Runs per task before a conflict is given up on and reported (default 2). */
  maxAttempts?: number;
}

export function overlaps(a: LaneTask, b: LaneTask): boolean {
  if (a.tags.length === 0 || b.tags.length === 0) return true;
  return a.tags.some(t => b.tags.includes(t));
}

export async function runLanes(opts: RunLanesOptions): Promise<LaneResult[]> {
  const { lanes } = laneCapacity(opts.projectDir, opts.wanted);
  const recipe = lanes > 1 ? loadRecipe(opts.projectDir) : undefined;
  const isolated = typeof recipe === 'object' ? recipe : undefined;
  const queue = [...opts.tasks];
  const running = new Map<string, { task: LaneTask; done: Promise<void> }>();
  const results: LaneResult[] = [];
  const maxAttempts = opts.maxAttempts ?? 2;
  const attempts = new Map<string, number>();

  const runOne = async (task: LaneTask): Promise<void> => {
    if (!isolated) {
      await opts.spawn(task, opts.projectDir);
      results.push({ id: task.id, cwd: opts.projectDir });
      return;
    }
    const root = mkdtempSync(join(tmpdir(), 'guide-lane-'));
    const space = join(root, 'space');
    try {
      const s = runStep(isolated.setup, space, opts.projectDir);
      if (!s.ok) throw new Error(`lane setup failed for ${task.id}: ${s.out.trim()}`);
      await opts.spawn(task, space);
      // A refused land leaves the source as it was; the task reruns from the source as it is now.
      let c = runStep(isolated.contribute, space, opts.projectDir);
      if (!c.ok && isolated.resolve && runStep(isolated.resolve, space, opts.projectDir).ok)
        c = runStep(isolated.contribute, space, opts.projectDir);
      const n = (attempts.get(task.id) ?? 0) + 1;
      attempts.set(task.id, n);
      if (!c.ok && n < maxAttempts) queue.unshift(task);
      else {
        const result: LaneResult = { id: task.id, cwd: space };
        if (n > 1) result.requeued = n - 1;
        if (!c.ok) result.conflict = runStep(isolated.conflict, space, opts.projectDir).out.trim();
        results.push(result);
      }
      runStep(isolated.teardown, space, opts.projectDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  while (queue.length || running.size) {
    while (running.size < lanes) {
      const busy = [...running.values()].map(r => r.task);
      const i = queue.findIndex(t => !busy.some(b => overlaps(t, b)));
      if (i < 0) break;
      const [task] = queue.splice(i, 1);
      running.set(task.id, { task, done: runOne(task).finally(() => running.delete(task.id)) });
    }
    if (running.size) await Promise.race([...running.values()].map(r => r.done));
  }
  return results;
}
