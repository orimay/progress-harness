import type { BoardTask, WebviewIntent } from '../shared/protocol.ts';

/**
 * THE ORDER THE TASKS LIST PAINTS, AND THE ONE THE REORDER ARROWS ACT ON.
 *
 * Its own module rather than logic inside `TasksTab.vue` so both can be asserted without mounting
 * a component (this suite's convention), and so the list order and the arrows can never disagree:
 * an arrow moves a task next to the row the READER sees above or below it, which is only a correct
 * instruction if the same function decided both.
 */

/** State first, because that is the order the lane serves work in. Equal numbers = one group. */
const STATE_ORDER: Record<string, number> = {
  in_progress: 0,
  validating: 1,
  open: 2,
  blocked: 3,
  questions: 4,
  feedback: 4,
  done: 5,
  archived: 5,
};

export function taskGroup(t: BoardTask): number {
  return STATE_ORDER[t.stateRaw ?? t.state] ?? 6;
}

/**
 * THE NAME A GROUP IS PAINTED UNDER, and the sentence that explains it — one entry per NUMBER in
 * `STATE_ORDER`, not one per state.
 *
 * Keyed by the group number because that is the only cut a reader can act on: `questions` and
 * `feedback` are one group, `done` and `archived` are another, and a heading drawn between two
 * states that share a number would promise a boundary the arrows do not stop at. Here rather than
 * with the pill vocabulary in `useBoard.ts` for the same reason the sort and the arrows live
 * together: whoever changes the cut has to change the name in the same edit.
 */
const GROUP_LABEL: Record<number, string> = {
  0: 'Running',
  1: 'Checking',
  2: 'Open',
  3: 'Blocked',
  4: 'Parked',
  5: 'Done',
  6: 'Other',
};

/** Why the arrows stop here is said on EVERY heading: an arrow that goes dead at a group edge is
 *  the complaint this grouping exists to answer, and the edge is now a thing on screen to hover. */
const WITHIN_GROUP = 'Reorder arrows move a task within its own group only.';

const GROUP_TITLE: Record<number, string> = {
  0: `Picked up by a worker and being worked on right now. ${WITHIN_GROUP}`,
  1: `Its own worker called it finished — the validate lane is checking that independently, and it can still come back. ${WITHIN_GROUP}`,
  2: `Ready to pick up: filed, not started, nothing in its way. ${WITHIN_GROUP}`,
  3: `Cannot proceed — waiting on another task to finish or on a condition being met. ${WITHIN_GROUP}`,
  4: `Waiting on the user: a question to answer, or feedback owed before the work goes on. ${WITHIN_GROUP}`,
  5: `Finished and verified, and anything archived out of the active list. ${WITHIN_GROUP}`,
  6: `In a state this board has no ordering rule for, so it is served last. ${WITHIN_GROUP}`,
};

/** One run of rows sharing a state group, with the words its heading is painted from. */
export interface TaskGroup {
  key: number;
  label: string;
  title: string;
  tasks: BoardTask[];
}

/**
 * THE SORTED LIST, CUT WHERE THE ARROWS ALREADY STOP.
 *
 * Built by walking `sortTasksForList` and starting a new group whenever `taskGroup` changes, so a
 * heading falls on exactly the boundaries `moveNeighbour` refuses to cross — by construction,
 * not by a second table that could drift from the first. Flattening the groups back out gives the
 * same list `sortTasksForList` returned, which is what the arrows are computed against.
 */
export function groupTasksForList(tasks: readonly BoardTask[]): TaskGroup[] {
  const groups: TaskGroup[] = [];
  for (const task of sortTasksForList(tasks)) {
    const key = taskGroup(task);
    const open = groups.at(-1);
    if (open?.key === key) open.tasks.push(task);
    else
      groups.push({
        key,
        label: GROUP_LABEL[key] ?? 'Other',
        title: GROUP_TITLE[key] ?? '',
        tasks: [task],
      });
  }
  return groups;
}

/**
 * State group, then the tracker's PRECEDENCE RANK, then newest first.
 *
 * The rank used to be left out of this list entirely, so it painted a different order from the one
 * the lane actually serves (`sortTasks` in `guide.ts`) — and an arrow would then have moved a task
 * in the tracker while its row stayed put. `rank`, not `priority`: the printed rank is rounded to
 * two decimals and midpoint placements tie under it (see `BoardTask.rank`). Unranked sorts last,
 * because marked work is served before unmarked whatever the number is.
 */
export function sortTasksForList(tasks: readonly BoardTask[]): BoardTask[] {
  return [...tasks].sort(
    (a, b) =>
      taskGroup(a) - taskGroup(b) ||
      (a.rank ?? Infinity) - (b.rank ?? Infinity) ||
      (b.createdAt ? Date.parse(b.createdAt) : 0) - (a.createdAt ? Date.parse(a.createdAt) : 0),
  );
}

/**
 * The row a move would land next to: the neighbour in the SORTED list, and only within the same
 * state group. A placement across groups is one nothing honours — the groups are states, not
 * ranks — so at a group edge there is no neighbour and the arrow is offered disabled rather than
 * offered and then refused.
 */
export function moveNeighbour(
  sorted: readonly BoardTask[],
  task: BoardTask,
  step: -1 | 1,
): BoardTask | undefined {
  const i = sorted.findIndex(t => t.id === task.id);
  if (i === -1) return undefined;
  const next = sorted[i + step];
  return next && taskGroup(next) === taskGroup(task) ? next : undefined;
}

/**
 * The intent an arrow sends: up = land immediately BEFORE the row above, down = immediately AFTER
 * the row below. Always an anchor, never a number — the tracker's ranks are midpoints and the host
 * routes this through the `prioritize` page, which computes one (see `moveTask` in the host).
 */
export function moveIntent(
  sorted: readonly BoardTask[],
  task: BoardTask,
  step: -1 | 1,
): null | WebviewIntent {
  const anchor = moveNeighbour(sorted, task, step);
  if (!anchor) return null;
  return step === -1
    ? { type: 'moveTask', taskId: task.id, before: anchor.id }
    : { type: 'moveTask', taskId: task.id, after: anchor.id };
}
