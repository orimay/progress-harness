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
 *
 * THE SAME HOLDER GONE TWICE IS A LOOP, NOT A ONE-OFF. MEASURED 2026-09-30: 7 of the 10 tasks
 * carrying a release line had two or more back to back (7x5st9yltel3mkhr8g6l: 7 in three minutes).
 * Each release served the task first again into whatever took its worker away. A task whose work
 * log already ENDS in a release line — nothing logged since — is parked on a question for the user
 * instead (`park`), with no second release line; the threshold is the judge path's own
 * (`same-way-exits.ts`).
 */
import type { Surreal } from 'surrealdb';
import { shortId } from '../tracker/db/schema.ts';
import { justCloseNote } from '../tracker/dx-notes.ts';
import { appendWorkLog, findTaskByShortId } from '../tracker/db/tasks.ts';
import { SAME_WAY_EXITS_BEFORE_THE_USER, sameWayQuestion } from './same-way-exits.ts';

/** The marker every release line carries, and what a repeat is counted by. */
export const RELEASE_MARK = 'released from its holder';

/** How a holder-gone release reads as the "way" a run ended, for the question. */
const HOLDER_GONE = 'the worker holding it was gone (window reload, crash, or an orphan shut down)';

/** Parks `question` on task `id` for the user; the host sends it through the tracker's page. */
export type ParkRepeat = (
  id: string,
  question: { ask: string; summary: string; verify: string },
) => Promise<void>;

/** How many release lines the work log ends in, back to back. */
function trailingReleases(workLog: readonly string[] | undefined): number {
  let count = 0;
  for (let i = (workLog?.length ?? 0) - 1; i >= 0 && workLog![i].includes(RELEASE_MARK); i--) count++;
  return count;
}

/** One released task, for the log line and the activity feed. */
export interface ReleasedTask {
  id: string;
  title: string;
}

/**
 * Release the tasks named by `subjects` from their dead holders, when they are still held — each
 * stays `in_progress`, first in line for the next worker. Subjects that are not tasks (a triage
 * worker's message id), tasks that have since moved on by themselves, and ids that no longer
 * resolve are skipped in silence — each of them is the normal case, not a fault. A task whose last
 * attempt was already a release is handed to `park` and left out of the returned list.
 */
export async function releaseStrandedTasks(
  db: Surreal,
  subjects: readonly string[],
  park: ParkRepeat,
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
    const count = trailingReleases(task.work_log) + 1;
    if (count >= SAME_WAY_EXITS_BEFORE_THE_USER) {
      await park(
        shortId(task.id),
        sameWayQuestion({
          title: task.summary || task.title,
          way: HOLDER_GONE,
          count,
          reason: 'nothing was logged since the last release',
        }),
      );
      continue;
    }
    await appendWorkLog(
      db,
      task.id,
      `[${new Date().toISOString()}] [decision] ${RELEASE_MARK}, still in progress and first in line: the worker holding this task is gone (window reload, crash, or an orphan shut down). Everything above this line is what that attempt actually finished — continue from there, do not restart.`,
    );
    await db.query('UPDATE $id SET started_at = NONE', { id: task.id });
    released.push({ id: shortId(task.id), title: task.summary || task.title });
  }
  return released;
}
