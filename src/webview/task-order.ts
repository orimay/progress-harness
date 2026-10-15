import type { BoardTask, WebviewIntent } from '../shared/protocol.ts';

/**
 * THE ORDER THE TASKS LIST PAINTS, AND THE ONE THE REORDER ARROWS ACT ON.
 *
 * Its own module rather than logic inside `TasksTab.vue` so both can be asserted without mounting
 * a component (this suite's convention), and so the list order and the arrows can never disagree:
 * an arrow moves a task next to the row the READER sees above or below it, which is only a correct
 * instruction if the same function decided both.
 */

/**
 * State first, because that is the order the reader asks in (msg:sanpyhqka2a8umzrkhe9): "in
 * progress -> open -> blocked -> done". Questions and checking sit between blocked and done: both
 * wait on someone else, and checking is one step from done. Equal numbers = one group.
 */
const STATE_ORDER: Record<string, number> = {
  in_progress: 1,
  open: 2,
  blocked: 3,
  questions: 4,
  feedback: 4,
  validating: 5,
  done: 6,
  archived: 6,
};

export function taskGroup(t: BoardTask): number {
  // Open, but out of the router's reach until a question, a defer or an ancestor's hold resolves:
  // it is not the next work, whatever its raw state says. A running task stays in progress — a
  // worker is on it, whatever its subtasks wait on.
  if (t.held && (t.stateRaw ?? t.state) !== 'in_progress') return STATE_ORDER.blocked;
  return STATE_ORDER[t.stateRaw ?? t.state] ?? 7;
}

/**
 * THE NAME A GROUP IS CALLED BY on the filter chips, and the sentence that explains it — one entry
 * per NUMBER in `STATE_ORDER`, not one per state.
 *
 * Keyed by the group number because that is the only cut a reader can act on: `questions` and
 * `feedback` are one group, `done` and `archived` are another, and a chip drawn between two states
 * that share a number would promise a boundary the arrows do not stop at. Here rather than with the
 * pill vocabulary in `useBoard.ts` for the same reason the sort and the arrows live together:
 * whoever changes the cut has to change the name in the same edit.
 */
const GROUP_LABEL: Record<number, string> = {
  1: 'In progress',
  2: 'Open',
  3: 'Blocked',
  4: 'Parked',
  5: 'Checking',
  6: 'Done',
  7: 'Other',
};

/** Why the arrows stop where they do is said on every chip: an arrow that goes dead next to a row
 *  in another state is the complaint the grouping exists to answer. */
const WITHIN_GROUP = 'Reorder arrows move a task among its siblings in the same state only.';

const GROUP_TITLE: Record<number, string> = {
  1: `A worker is on it now. ${WITHIN_GROUP}`,
  2: `Ready to pick up with nothing in its way, in the order the router serves them. ${WITHIN_GROUP}`,
  3: `Cannot proceed — waiting on another task to finish or on a condition being met. ${WITHIN_GROUP}`,
  4: `Waiting on the user: a question to answer, or feedback owed before the work goes on. ${WITHIN_GROUP}`,
  5: `Its own worker called it finished — the validate lane is checking that independently, and it can still come back. ${WITHIN_GROUP}`,
  6: `Finished and verified, and anything archived out of the active list. ${WITHIN_GROUP}`,
  7: `In a state this board has no ordering rule for, so it is served last. ${WITHIN_GROUP}`,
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
 * One row and the families of its subtasks, drawn nested UNDER it, each on its own rail inside this
 * one — so every level of the tree reads as its own block. `depth` is the steps from `root` up to
 * the row it nests under: 1 for a direct child, more when the parent between them is not painted
 * (the gap is drawn as that many rails, so the row still sits at its true level); 0 for a
 * top-level family.
 */
export interface TaskFamily {
  root: BoardTask;
  depth: number;
  children: TaskFamily[];
}

/**
 * THE TASKS TAB'S ONE TREE (msg:sanpyhqka2a8umzrkhe9): "I can't see why the current task is not
 * progressing, since blocked subitems are moved out to a separate list".
 *
 * Every row nests under its nearest ancestor in `tasks`, WHATEVER STATE EITHER IS IN, so a blocked
 * subtask stays under the running task it holds up. A row whose parent is not in the list (done, or
 * hidden by a filter) nests under the nearest ancestor that is, as many rails deep as the levels
 * between them, and is a root of its own when none is.
 *
 * Siblings, roots included, are ordered by the first `sortTasksForList` place anywhere in their
 * subtree: a tree holding in-progress work comes before one that is only open, and so on down to
 * done, with the router's serve order inside each state.
 */
export function taskTree(tasks: readonly BoardTask[]): TaskFamily[] {
  const byId = new Map(tasks.map(t => [t.id, t]));
  /** `t`'s ancestors, parent first. The board ships the whole chain (`ancestors`); a row without
   *  one walks the parents in this list. */
  const chainOf = (t: BoardTask): string[] => {
    if (t.ancestors) return t.ancestors;
    const chain: string[] = [];
    for (let p = t.parent; p && chain.length <= tasks.length; p = byId.get(p.id)?.parent) chain.push(p.id);
    return chain;
  };
  const place = new Map(sortTasksForList(tasks).map((t, i) => [t.id, i]));
  const nodes = new Map(tasks.map(t => [t.id, { root: t, depth: 0, children: [] as TaskFamily[] }]));
  const roots: TaskFamily[] = [];
  for (const node of nodes.values()) {
    const chain = chainOf(node.root);
    const at = chain.findIndex(id => nodes.has(id));
    if (at < 0) roots.push(node);
    else {
      node.depth = at + 1;
      nodes.get(chain[at])!.children.push(node);
    }
  }
  const first = (f: TaskFamily): number =>
    Math.min(place.get(f.root.id)!, ...f.children.map(first));
  const order = (fs: TaskFamily[]): TaskFamily[] => {
    for (const f of fs) order(f.children);
    const key = new Map(fs.map(f => [f, first(f)]));
    return fs.sort((a, b) => branchGroup(a) - branchGroup(b) || key.get(a)! - key.get(b)!);
  };
  return order(roots);
}

/**
 * THE STATE A BRANCH SORTS BY AMONG ITS SIBLINGS (msg:77h76wqxptx82fzdj9g0): "running, open,
 * blocked, in order the tasks are worked on". Running work anywhere inside puts it with the running
 * ones; otherwise its own row's state decides — a blocked subtask holding open children still waits,
 * so it goes after its open siblings, not among them.
 */
function branchGroup(f: TaskFamily): number {
  return holdsInProgress(f) ? STATE_ORDER.in_progress : taskGroup(f.root);
}

/** The tree read top to bottom, a parent before its subtasks — the order the rows are painted in,
 *  and so the list the reorder arrows are computed against. */
export function flattenTree(families: readonly TaskFamily[]): BoardTask[] {
  return families.flatMap(f => [f.root, ...flattenTree(f.children)]);
}

/** Whether `f` or any task under it is being worked on now — such a branch is painted open. */
export function holdsInProgress(f: TaskFamily): boolean {
  return (f.root.stateRaw ?? f.root.state) === 'in_progress' || f.children.some(holdsInProgress);
}

function holdsBlocked(f: TaskFamily): boolean {
  return taskGroup(f.root) === STATE_ORDER.blocked || f.children.some(holdsBlocked);
}

function holdsOpen(f: TaskFamily): boolean {
  return taskGroup(f.root) === STATE_ORDER.open || f.children.some(holdsOpen);
}

/**
 * WHAT A BRANCH'S CHEVRON SAYS IS INSIDE IT (msg:zitcru2k9c08l2c2y5dc): "highlight the arrow that
 * expands the list if it has the running task inside. And if it has blockers and not running inside,
 * then make it yellow" — and blue when only open work waits there (msg:77h76wqxptx82fzdj9g0).
 * Subtasks only: the row's own pill already says its state.
 */
export function branchTone(f: TaskFamily): 'active' | 'blocked' | 'open' | undefined {
  if (f.children.some(holdsInProgress)) return 'active';
  if (f.children.some(holdsBlocked)) return 'blocked';
  if (f.children.some(holdsOpen)) return 'open';
  return undefined;
}

/** The status colour a subtask is listed in: its branch's sort state, one of the three the list
 *  orders by, or none for a state outside them. */
export function subtaskStatus(f: TaskFamily): 'active' | 'blocked' | 'open' | undefined {
  const group = branchGroup(f);
  if (group === STATE_ORDER.in_progress) return 'active';
  if (group === STATE_ORDER.open) return 'open';
  if (group === STATE_ORDER.blocked) return 'blocked';
  return undefined;
}

/**
 * THE SUBTASKS A SELF-EXPANDED CARD LISTS, in the order the tree paints them under it, each with the
 * branch it heads in `tasks` (for its status colour). A subtask `tasks` has no row for keeps the
 * host's order, after the ones it has.
 */
export function orderedSubtasks<R extends { id: string }>(
  parentId: string,
  subtasks: readonly R[],
  tasks: readonly BoardTask[],
): { ref: R; family?: TaskFamily }[] {
  const find = (fs: readonly TaskFamily[]): TaskFamily | undefined => {
    for (const f of fs) {
      const hit = f.root.id === parentId ? f : find(f.children);
      if (hit) return hit;
    }
    return undefined;
  };
  const children = find(taskTree(tasks))?.children ?? [];
  const at = (id: string) => {
    const i = children.findIndex(c => c.root.id === id);
    return i < 0 ? Infinity : i;
  };
  return [...subtasks]
    .sort((a, b) => at(a.id) - at(b.id) || 0)
    .map(ref => ({ ref, family: children.find(c => c.root.id === ref.id) }));
}

/** Whether task `id` is `f` or under it. */
export function holdsTask(f: TaskFamily, id: string): boolean {
  return f.root.id === id || f.children.some(c => holdsTask(c, id));
}

/**
 * DONE SUBTASKS UNDER THE TASK THEY BELONG TO (msg:aoj9qpztfo307y3qcecy): "tasks should also list
 * subtasks that were done (but it must be clear they are done)". The live list carries no done
 * task, so each one in `done` is hung on the rail of the family whose row is its parent — at the
 * END of that rail, where done sorts in the tree (msg:sanpyhqka2a8umzrkhe9: done goes last "to not
 * stand in the way") — with its own done subtasks under it in turn. A done task whose parent is not
 * painted is left out. The row marks itself done (`TaskRow`'s `settled`).
 */
export function withDoneSubtasks(families: readonly TaskFamily[], done: readonly BoardTask[]): TaskFamily[] {
  const doneUnder = (id: string): TaskFamily[] =>
    done.filter(d => d.parent?.id === id).map(d => ({ root: d, depth: 1, children: doneUnder(d.id) }));
  const hang = (f: TaskFamily): TaskFamily => ({
    ...f,
    children: [...f.children.map(hang), ...doneUnder(f.root.id)],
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
 * so a placement next to anything else is one nothing honours; past the first or last sibling, or at
 * a sibling in another state, there is no neighbour and the arrow is offered disabled rather than
 * offered and then undone. Rows between two siblings (a subtree in the tree) are stepped over.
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
    if (next.parent?.id !== task.parent?.id) continue;
    if (taskGroup(next) !== taskGroup(task)) break;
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
