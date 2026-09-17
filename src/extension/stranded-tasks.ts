/**
 * A TASK WHOSE WORKER IS GONE HAS TO GO BACK TO THE POOL.
 *
 * `in_progress` means one thing: a worker is holding this task right now. When the holder is a
 * process that no longer exists — the window was reloaded, the host crashed, the orphan reaper just
 * terminated it — the row keeps saying "somebody is on this" and every reader believes it: the
 * board paints it as running work, the task lane's resume half serves it before the open backlog
 * (so it is the only task that can be picked up), and `start` on anything else is refused with
 * "one task at a time". Nothing clears it, because the only thing that ever wrote `open` back was
 * the worker itself.
 *
 * WHAT IS RELEASED, and nothing else: a task NAMED BY A REGISTRY ENTRY of a worker this harness
 * spawned and that is now gone (see `worker-registry.ts` — the subject is recorded at spawn). The
 * tracker is shared: a Claude Code session driving the same store through the plugin holds tasks
 * `in_progress` too, and those are somebody else's live work. A sweep over "every in_progress task"
 * would take them away mid-edit. If we did not spawn it, we do not release it.
 *
 * The release is recorded on the task's own work log, because the next worker to pick it up reads
 * exactly that log to find out where it stands — and "the previous attempt was cut off" is the most
 * important thing it can know about the state it is inheriting.
 */
import type { Surreal } from 'surrealdb';
import { shortId } from '../tracker/db/schema.ts';
import { appendWorkLog, findTaskByShortId, setTaskState } from '../tracker/db/tasks.ts';

/** One released task, for the log line and the activity feed. */
export interface ReleasedTask {
  id: string;
  title: string;
}

/**
 * Hand the tasks named by `subjects` back to the pool, when they are still held. Subjects that are
 * not tasks (a triage worker's message id), tasks that have since moved on by themselves, and ids
 * that no longer resolve are skipped in silence — each of them is the normal case, not a fault.
 */
export async function releaseStrandedTasks(
  db: Surreal,
  subjects: readonly string[],
): Promise<ReleasedTask[]> {
  const released: ReleasedTask[] = [];
  for (const subject of new Set(subjects)) {
    const task = await findTaskByShortId(db, subject);
    // Only `in_progress` is a HOLD. A task the dead worker left `validating`, parked on a question
    // or finished is not stranded — it is in a state some other lane owns, and taking it back to
    // `open` would undo that lane's work rather than unstick anything.
    if (!task || task.state !== 'in_progress') continue;
    await appendWorkLog(
      db,
      task.id,
      `[${new Date().toISOString()}] [decision] released back to the pool: the worker holding this task is gone (window reload, crash, or an orphan shut down). Everything above this line is what that attempt actually finished — continue from there, do not restart.`,
    );
    await setTaskState(db, task.id, 'open');
    released.push({ id: shortId(task.id), title: task.summary || task.title });
  }
  return released;
}
