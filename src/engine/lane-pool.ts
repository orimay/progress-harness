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
  /** Validate lane's verdict; absent when no validate hook was given. */
  approved?: boolean;
  /** Times the validate lane judged this task (a clean landing adds none). */
  validations?: number;
}

/** Order of lanes: task -> validate -> weave. Weave exists only with a passing recipe. */
export type LaneName = 'task' | 'validate' | 'weave';
export interface LaneEvent {
  lane: LaneName;
  id: string;
  phase: 'start' | 'end';
}

export interface RunLanesOptions {
  projectDir: string;
  wanted: number;
  tasks: LaneTask[];
  spawn: (task: LaneTask, cwd: string) => Promise<void>;
  /** Runs per task before a conflict is given up on and reported (default 2). */
  maxAttempts?: number;
  /** Validate lane: judges a finished change in its space. Rejected changes never land. */
  validate?: (task: LaneTask, cwd: string) => Promise<boolean>;
  onEvent?: (e: LaneEvent) => void;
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
  const emit = (lane: LaneName, id: string, phase: 'start' | 'end') => opts.onEvent?.({ lane, id, phase });
  const validations = new Map<string, number>();
  const judge = async (task: LaneTask, cwd: string): Promise<boolean | undefined> => {
    if (!opts.validate) return undefined;
    emit('validate', task.id, 'start');
    validations.set(task.id, (validations.get(task.id) ?? 0) + 1);
    const ok = await opts.validate(task, cwd);
    emit('validate', task.id, 'end');
    return ok;
  };
  const verdict = (r: LaneResult, approved: boolean | undefined): LaneResult =>
    approved === undefined ? r : { ...r, approved, validations: validations.get(r.id) };
  // Weave lane: one landing at a time; it only writes the source, never another lane's space.
  let weave: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => T): Promise<T> => {
    const next = weave.then(fn);
    weave = next.catch(() => undefined);
    return next;
  };

  const runOne = async (task: LaneTask): Promise<void> => {
    if (!isolated) {
      emit('task', task.id, 'start');
      await opts.spawn(task, opts.projectDir);
      emit('task', task.id, 'end');
      results.push(verdict({ id: task.id, cwd: opts.projectDir }, await judge(task, opts.projectDir)));
      return;
    }
    const root = mkdtempSync(join(tmpdir(), 'guide-lane-'));
    const space = join(root, 'space');
    try {
      const s = runStep(isolated.setup, space, opts.projectDir);
      if (!s.ok) throw new Error(`lane setup failed for ${task.id}: ${s.out.trim()}`);
      emit('task', task.id, 'start');
      await opts.spawn(task, space);
      emit('task', task.id, 'end');
      const approved = await judge(task, space);
      if (approved === false) {
        results.push(verdict({ id: task.id, cwd: space }, false));
        runStep(isolated.teardown, space, opts.projectDir);
        return;
      }
      // A refused land leaves the source as it was; the task reruns from the source as it is now.
      const c = await serial(() => {
        emit('weave', task.id, 'start');
        let r = runStep(isolated.contribute, space, opts.projectDir);
        if (!r.ok && isolated.resolve && runStep(isolated.resolve, space, opts.projectDir).ok)
          r = runStep(isolated.contribute, space, opts.projectDir);
        emit('weave', task.id, 'end');
        return r;
      });
      const n = (attempts.get(task.id) ?? 0) + 1;
      attempts.set(task.id, n);
      if (!c.ok && n < maxAttempts) queue.unshift(task);
      else {
        const result = verdict({ id: task.id, cwd: space }, approved);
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
