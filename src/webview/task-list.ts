import type { BoardFinishedTask, BoardTask } from '../shared/protocol.ts';

/**
 * THE ALL TASKS LIST: every task that is not archived — live and done — newest completion first,
 * narrowed by words, by who started it, and by whether it has subtasks.
 *
 * Built from the two sets the snapshot carries: `tasks` (live, full bodies) and `finishedTasks`
 * (done, lean). Its own module so the order and the filters can be asserted without mounting.
 */
export interface ListedTask {
  id: string;
  ask: string;
  summary?: string;
  /** The tracker state, `done` for every finished row. */
  state: string;
  /** ISO stamp of when it was filed. */
  createdAt?: string;
  /** ISO stamp. Absent on a live task — it has not finished. */
  completedAt?: string;
  origin: 'claude' | 'user';
  /** Short id of the task it is part of. */
  parent?: string;
  /** Some non-archived task names this one as its parent. */
  isParent: boolean;
}

export interface TaskListFilter {
  /** Matched case-insensitively against `summary` and `ask`, as the Tasks tab matches. */
  query: string;
  /** `null` = either. */
  origin: 'claude' | 'user' | null;
  /** `null` = either. */
  parent: boolean | null;
}

export const EMPTY_LIST_FILTER: TaskListFilter = { query: '', origin: null, parent: null };

export function listFilterIsActive(f: TaskListFilter): boolean {
  return f.query.trim() !== '' || f.origin !== null || f.parent !== null;
}

const time = (at?: string): number => (at ? Date.parse(at) || 0 : 0);

/**
 * Both sets as one list, by completion date DESCENDING. A live task has no completion date and
 * sorts FIRST — the not-yet-finished end of the timeline, as SQL's `DESC` puts NULL first — newest
 * filed first among themselves.
 */
export function listTasks(
  live: readonly BoardTask[],
  finished: readonly BoardFinishedTask[],
): ListedTask[] {
  const parents = new Set<string>();
  for (const t of live) if (t.parent) parents.add(t.parent.id);
  for (const t of finished) if (t.parent) parents.add(t.parent);

  const liveRows = [...live]
    .sort((a, b) => time(b.createdAt) - time(a.createdAt))
    .map<ListedTask>(t => ({
      id: t.id,
      ask: t.ask,
      summary: t.summary,
      state: t.stateRaw ?? t.state,
      createdAt: t.createdAt,
      origin: t.origin ?? 'claude',
      parent: t.parent?.id,
      isParent: parents.has(t.id),
    }));
  const doneRows = [...finished]
    .sort((a, b) => time(b.completedAt) - time(a.completedAt))
    .map<ListedTask>(({ archived, ...t }) => ({
      ...t,
      state: archived ? 'archived' : 'done',
      isParent: parents.has(t.id),
    }));
  return [...liveRows, ...doneRows];
}

export function matchesListed(task: ListedTask, f: TaskListFilter): boolean {
  const q = f.query.trim().toLowerCase();
  if (q && !`${task.summary ?? ''}\n${task.ask}`.toLowerCase().includes(q)) return false;
  if (f.origin !== null && task.origin !== f.origin) return false;
  return f.parent === null || task.isParent === f.parent;
}

export function filterListed(tasks: readonly ListedTask[], f: TaskListFilter): ListedTask[] {
  return tasks.filter(t => matchesListed(t, f));
}
