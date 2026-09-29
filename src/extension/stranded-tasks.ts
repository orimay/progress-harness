/**
 * A TASK WHOSE WORKER IS GONE HAS TO BE PICKED UP AGAIN — FIRST, AND STILL IN PROGRESS.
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
 * WHAT "RELEASED" WRITES: the task STAYS `in_progress`, and only `started_at` is cleared. USER
 * RULING, 2026-09-25: "if the task was dropped (e.g. due to tokens running out), the task must keep
 * its place in line (first place, still in progress)". Writing `open` handed it to the backlog
 * walk, which serves by rank and sort order — so a task started by name, or outranked while it
 * ran, went behind other work. Kept `in_progress`, the lane's resume half serves it before any open
 * leaf. Clearing `started_at` is what makes that immediate: it dates the CURRENT run, and without
 * it the row reads neither as another lane's fresh claim (`foreignFreshClaim`) nor as a live holder
 * that locks out an explicit `start` elsewhere (`holderIsStale` in `tracker/step.ts`).
 *
 * The release is recorded on the task's own work log, because the next worker to pick it up reads
 * exactly that log to find out where it stands — and "the previous attempt was cut off" is the most
 * important thing it can know about the state it is inheriting.
 */
import type { Surreal } from 'surrealdb';
import { shortId } from '../tracker/db/schema.ts';
import { justCloseNote } from '../tracker/dx-notes.ts';
import { appendWorkLog, findTaskByShortId } from '../tracker/db/tasks.ts';

/** One released task, for the log line and the activity feed. */
export interface ReleasedTask {
  id: string;
  title: string;
}

/**
 * Release the tasks named by `subjects` from their dead holders, when they are still held — each
 * stays `in_progress`, first in line for the next worker. Subjects that are not tasks (a triage
 * worker's message id), tasks that have since moved on by themselves, and ids that no longer
 * resolve are skipped in silence — each of them is the normal case, not a fault.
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
    // A task a live note has declared done needs a human close, not another worker: each release
    // re-dispatched ix7bruuphc52lsdbp2gb into a run that read the page and died before closing.
    if (justCloseNote(task.dx_notes)) continue;
    await appendWorkLog(
      db,
      task.id,
      `[${new Date().toISOString()}] [decision] released from its holder, still in progress and first in line: the worker holding this task is gone (window reload, crash, or an orphan shut down). Everything above this line is what that attempt actually finished — continue from there, do not restart.`,
    );
    await db.query('UPDATE $id SET started_at = NONE', { id: task.id });
    released.push({ id: shortId(task.id), title: task.summary || task.title });
  }
  return released;
}
