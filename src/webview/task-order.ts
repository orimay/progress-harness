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
  validating: 1,
  in_progress: 2,
  open: 2,
  blocked: 3,
  questions: 4,
  feedback: 4,
  done: 5,
  archived: 5,
};

export function taskGroup(t: BoardTask): number {
  // Open, but out of the router's reach until a question, a defer or an ancestor's hold resolves:
  // it is not the next work, whatever its raw state says.
  if (t.held) return STATE_ORDER.blocked;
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
  1: `Its own worker called it finished — the validate lane is checking that independently, and it can still come back. ${WITHIN_GROUP}`,
  2: `Being worked on now, or ready to pick up with nothing in its way, in the order the router serves them — a running task sits in its tree place, and the state pill on each row says which. ${WITHIN_GROUP}`,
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
 * One row and the families of its subtasks, drawn nested ABOVE it, each on its own rail inside
 * this one — so every level of the tree reads as its own block. `depth` is the steps from `root`
 * up to the row it nests under: 1 for a direct child, more when the parent between them was served
 * apart from it (the gap is drawn as that many rails, so the row still sits at its true level);
 * 0 for a top-level family.
 */
export interface TaskFamily {
  root: BoardTask;
  depth: number;
  children: TaskFamily[];
}

/**
 * THE PAINTED GROUP CUT INTO FAMILIES — what the tab spaces apart — WITHOUT MOVING A ROW.
 *
 * The router serves a parent after its children, so a family reads as its subtasks followed by the
 * parent that closes it. A row joins the family of the next row only when that row is its ancestor
 * in the same list and same group; a child served apart from its family (waiting on a blocker
 * elsewhere, or with its parent in another group) stays a top-level row at its served place. Read
 * off the list it is given (the filtered one): a row whose parent is not in it (done, or hidden by
 * a filter) nests under the nearest ancestor that is, as many rails deep as the levels between
 * them, and is a root of its own when none is.
 */
export function nestTasks(tasks: readonly BoardTask[]): TaskFamily[] {
  const byId = new Map(tasks.map(t => [t.id, t]));
  /** `t`'s ancestors, parent first. The board ships the whole chain (`ancestors`); a row without
   *  one walks the parents in this list. */
  const chainOf = (t: BoardTask): string[] => {
    if (t.ancestors) return t.ancestors;
    const chain: string[] = [];
    for (let p = t.parent; p && chain.length <= tasks.length; p = byId.get(p.id)?.parent) chain.push(p.id);
    return chain;
  };
  /** Steps from `t` up to `ancestor` — hidden levels between them included — or undefined when
   *  `ancestor` is not on its chain or sits in another group. */
  const depthUnder = (t: BoardTask, ancestor: BoardTask): number | undefined => {
    if (taskGroup(ancestor) !== taskGroup(t)) return undefined;
    const at = chainOf(t).indexOf(ancestor.id);
    return at < 0 ? undefined : at + 1;
  };
  const families: TaskFamily[] = [];
  for (const task of tasks) {
    const children: TaskFamily[] = [];
    for (let last = families.at(-1); last; last = families.at(-1)) {
      const depth = depthUnder(last.root, task);
      if (depth === undefined) break;
      families.pop();
      children.unshift({ ...last, depth });
    }
    families.push({ root: task, depth: 0, children });
  }
  return families;
}

/**
 * DONE SUBTASKS UNDER THE TASK THEY BELONG TO (msg:aoj9qpztfo307y3qcecy): "tasks should also list
 * subtasks that were done (but it must be clear they are done)". The live list carries no done
 * task, so each one in `done` is hung on the rail of the family whose row is its parent — at the
 * TOP of that rail, since it finished before the open subtasks under it — with its own done
 * subtasks under it in turn. A done task whose parent is not painted is left out. The row marks
 * itself done (`TaskRow`'s `settled`).
 */
export function withDoneSubtasks(families: readonly TaskFamily[], done: readonly BoardTask[]): TaskFamily[] {
  const doneUnder = (id: string): TaskFamily[] =>
    done.filter(d => d.parent?.id === id).map(d => ({ root: d, depth: 1, children: doneUnder(d.id) }));
  const hang = (f: TaskFamily): TaskFamily => ({
    ...f,
    children: [...doneUnder(f.root.id), ...f.children.map(hang)],
  });
  return families.map(hang);
}

/**
 * State group, then the ROUTER'S OWN SERVE ORDER (`serveIndex`, from `foldServeOrder`), then the
 * tracker's precedence rank, then newest first.
 *
 * `serveIndex` is the router's replayed picks, so within a group the list is exactly what the lane
 * will take next: marks, `sort_order`, children before their parent, a blocked task right after
 * its blocker. Rank and age only order a row the host sent without a position. `rank`, not
 * `priority`: the printed rank is rounded to two decimals and midpoint placements tie under it
 * (see `BoardTask.rank`). Unranked sorts last, because marked work is served before unmarked.
 */
export function sortTasksForList(tasks: readonly BoardTask[]): BoardTask[] {
  return [...tasks].sort(
    (a, b) =>
      taskGroup(a) - taskGroup(b) ||
      (a.serveIndex ?? Infinity) - (b.serveIndex ?? Infinity) ||
      (a.rank ?? Infinity) - (b.rank ?? Infinity) ||
      (b.createdAt ? Date.parse(b.createdAt) : 0) - (a.createdAt ? Date.parse(a.createdAt) : 0),
  );
}

/**
 * The row a move would land next to: the nearest SIBLING in the painted list — same state group,
 * same `parent`. Siblings are the only rows the router orders against each other (`sortSiblings`),
 * so a placement next to anything else is one nothing honours; past the first or last sibling there
 * is no neighbour and the arrow is offered disabled rather than offered and then undone.
 *
 * `far` = the FARTHEST sibling that way instead of the nearest: the anchor of a move all the way to
 * the top or bottom of the group.
 */
export function moveNeighbour(
  sorted: readonly BoardTask[],
  task: BoardTask,
  step: -1 | 1,
  far = false,
): BoardTask | undefined {
  const i = sorted.findIndex(t => t.id === task.id);
  if (i === -1) return undefined;
  let found: BoardTask | undefined;
  for (let j = i + step; j >= 0 && j < sorted.length; j += step) {
    const next = sorted[j];
    if (taskGroup(next) !== taskGroup(task)) break;
    if (next.parent?.id !== task.parent?.id) continue;
    found = next;
    if (!far) break;
  }
  return found;
}

/**
 * The intent an arrow sends: up = land immediately BEFORE the row above, down = immediately AFTER
 * the row below; `far` anchors to the first or last sibling instead. Always an anchor, never a
 * number — the tracker's ranks are midpoints and the host routes this through the `prioritize`
 * page, which computes one (see `moveTask` in the host).
 */
export function moveIntent(
  sorted: readonly BoardTask[],
  task: BoardTask,
  step: -1 | 1,
  far = false,
): null | WebviewIntent {
  const anchor = moveNeighbour(sorted, task, step, far);
  if (!anchor) return null;
  return step === -1
    ? { type: 'moveTask', taskId: task.id, before: anchor.id }
    : { type: 'moveTask', taskId: task.id, after: anchor.id };
}
