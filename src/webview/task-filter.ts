import type { BoardTask } from '../shared/protocol.ts';
import type { TaskGroup } from './task-order.ts';

/**
 * WHAT THE TASKS LIST IS NARROWED TO, and the one place that decides whether a row survives it.
 *
 * Its own module for the same two reasons `task-order.ts` is one: the rule can be asserted without
 * mounting a component, and — more importantly — the narrowing is applied to the GROUPS
 * `groupTasksForList` already built rather than to the raw task array. Order, headings and group
 * membership stay owned by that module, so a filtered list is the same list with rows removed and
 * the two can never answer differently about where a task belongs.
 *
 * The board's own fields are the whole vocabulary here: `BoardTask` carries `ask`, `summary`,
 * `state`, `tags` and `origin`, so those are the dimensions offered. The proto's deadline,
 * repeats and people dimensions have nothing behind them on this board and are deliberately
 * absent — an offered control that can never narrow anything is worse than no control.
 */
export interface TaskFilter {
  /** Free text, matched case-insensitively against a task's `summary` and its `ask`. */
  query: string;
  /** A `TaskGroup.key` — the SAME six groups the list is painted in, not a second state
   *  vocabulary. `null` means every group. */
  group: null | number;
  /** Tags a task must carry ALL of: each chip narrows further, which is what a reader adding a
   *  second chip is asking for. */
  tags: string[];
  /** Who filed the task — `BoardTask.origin`. `null` means either. A task with no `origin` counts
   *  as Claude's, the same default the host applies when it builds the snapshot. */
  origin: 'claude' | 'user' | null;
}

export const EMPTY_FILTER: TaskFilter = { query: '', group: null, tags: [], origin: null };

/** Whether anything is being hidden. Drives the "a filter is on" mark and the Clear control —
 *  both of which must be absent when they would have nothing to say or nothing to undo. */
export function filterIsActive(f: TaskFilter): boolean {
  return f.query.trim() !== '' || f.group !== null || f.tags.length > 0 || f.origin !== null;
}

/**
 * Does this task survive the TEXT, TAG and CREATOR parts of the filter?
 *
 * The group half is deliberately not asked here: it is a property of the group a row sits in, not
 * of the row, and applying it per-task would duplicate `taskGroup`'s table.
 */
export function matchesTask(task: BoardTask, f: TaskFilter): boolean {
  const q = f.query.trim().toLowerCase();
  // Summary AND ask, because a task filed from the capture box has no summary until triage has
  // written one — matching the summary alone would make the newest work the hardest to find.
  if (q && !`${task.summary ?? ''}\n${task.ask}`.toLowerCase().includes(q)) return false;
  if (f.origin !== null && (task.origin ?? 'claude') !== f.origin) return false;
  const tags = task.tags ?? [];
  return f.tags.every(t => tags.includes(t));
}

/**
 * The groups as they should be PAINTED under this filter: the chosen group only, each stripped of
 * the rows that do not match, and a group left with no rows dropped entirely — a heading over
 * nothing claims a state has work in it when it does not.
 */
export function filterTaskGroups(groups: readonly TaskGroup[], f: TaskFilter): TaskGroup[] {
  const out: TaskGroup[] = [];
  for (const g of groups) {
    if (f.group !== null && g.key !== f.group) continue;
    const tasks = g.tasks.filter(t => matchesTask(t, f));
    if (tasks.length > 0) out.push({ ...g, tasks });
  }
  return out;
}

/** Every tag the board's tasks actually carry, in one sorted run. The tag row is painted from this
 *  and is therefore ABSENT on a tracker whose tasks have no tags, rather than empty. */
export function tagsInTasks(tasks: readonly BoardTask[]): string[] {
  return [...new Set(tasks.flatMap(t => t.tags ?? []))].sort((a, b) => a.localeCompare(b));
}

/**
 * THE FILTER, SAID IN WORDS — the sentence that goes on the "narrowed" mark and inside the
 * no-match message, so an empty list reads as "your filter hid everything" and never as the
 * empty-tracker copy.
 *
 * `groupLabel` is passed in rather than looked up: the caller builds its chips from the real
 * groups, which already carry the name `task-order.ts` painted them under.
 */
export function describeFilter(f: TaskFilter, groupLabel?: string): string {
  const parts: string[] = [];
  const q = f.query.trim();
  // The quoted words alone, with no verb in front of them: every site that prints this already
  // supplies one ("No task matches …", "Showing 3 of 6 tasks — …"), and a `matching` folded in
  // here came out as "No task matches matching “x”".
  if (q) parts.push(`“${q}”`);
  if (f.group !== null) parts.push(`in ${groupLabel ?? 'that state'}`);
  if (f.tags.length > 0) parts.push(`tagged ${f.tags.join(' + ')}`);
  if (f.origin !== null) parts.push(f.origin === 'user' ? 'made by you' : 'made by Harness');
  return parts.join(' · ');
}
