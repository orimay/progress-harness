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
