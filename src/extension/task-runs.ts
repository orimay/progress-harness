import type { ChainStepView } from '../shared/protocol.ts';
import type { WorkerAssignment } from './harness.ts';

/** One running task worker: the pair it runs on, its task, and the chain walk it was spawned from. */
export interface TaskRun {
  assignment: WorkerAssignment;
  taskId: string;
  /** A step ahead came back: the switch waits on this worker's next progress log. */
  pendingSwitch?: boolean;
  trace?: ChainStepView[];
}

/**
 * EVERY RUNNING TASK WORKER, KEYED BY TASK — with `progressHarness.taskLanes` above 1 several run at
 * once, and a single folder slot let the newest overwrite the rest: the board and the session-cap
 * checks then saw only the latest worker.
 */
export class TaskRuns {
  private readonly runs = new Map<string, TaskRun>();

  start(run: Omit<TaskRun, 'trace'>, trace: ChainStepView[] | undefined): TaskRun {
    const r: TaskRun = { ...run, trace };
    this.runs.delete(r.taskId);
    this.runs.set(r.taskId, r);
    return r;
  }

  /** Drops `run` only while it is still the one tracked for its task. */
  end(run: TaskRun): void {
    if (this.runs.get(run.taskId) === run) this.runs.delete(run.taskId);
  }

  get(taskId: string): TaskRun | undefined {
    return this.runs.get(taskId);
  }

  isLive(run: TaskRun): boolean {
    return this.runs.get(run.taskId) === run;
  }

  all(): TaskRun[] {
    return [...this.runs.values()];
  }

  /** The trace of the newest live run — what the task lane's row paints. */
  latestTrace(): ChainStepView[] | undefined {
    return this.all().at(-1)?.trace;
  }
}
