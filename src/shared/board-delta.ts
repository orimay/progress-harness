import type { BoardSnapshot, BoardTask } from './protocol.ts';

/**
 * WHAT ACTUALLY MOVED BETWEEN TWO SNAPSHOTS.
 *
 * The board used to post the WHOLE snapshot on every tracker write — and a tracker write is a
 * work-log line, several a second while a worker runs. Most of that payload is task BODIES (~51 KB
 * measured on the live store) that did not change: the reader's own text, sent back to them
 * hundreds of times a minute, each time re-parsed and re-rendered.
 *
 * A delta says four things and nothing else:
 *   - `fields`: the top-level pieces whose JSON differs (counts, lane, agents, activity, the
 *     settings block…), each whole, because they are small and merging them by key would be a
 *     second diff format to get wrong.
 *   - `removed`: the top-level keys `next` no longer has. Not `fields[key] = undefined`: the frame
 *     crosses `postMessage` as JSON, which drops an `undefined` value, so the key arrived missing
 *     and the reader kept the old value — a board stuck on `trackerPending` ("reading") forever.
 *   - `tasks.upsert`: only the task rows whose content changed, by id.
 *   - `tasks.order`: every id, in order. Removals need no list of their own — a task that is gone
 *     is simply not in the order, and rebuilding from the order is what makes a patched list
 *     exactly the list the host holds rather than "close enough".
 *
 * Both halves are pure and shared by the host and the webview, so the thing that produces a patch
 * and the thing that applies it can never drift into two different opinions.
 */
export interface BoardDelta {
  fields?: Partial<Omit<BoardSnapshot, 'tasks'>>;
  removed?: string[];
  tasks?: { order: string[]; upsert: BoardTask[] };
}

/** Field-by-field JSON comparison. The snapshot is a plain serialisable object by contract. */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The delta from `prev` to `next`, or `null` when nothing at all moved (no frame worth sending). */
export function diffSnapshots(prev: BoardSnapshot, next: BoardSnapshot): BoardDelta | null {
  const fields: Record<string, unknown> = {};
  const removed: string[] = [];
  const was = prev as unknown as Record<string, unknown>;
  const now = next as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(was), ...Object.keys(now)]);
  for (const key of keys) {
    if (key === 'tasks') continue;
    const before = was[key];
    const after = now[key];
    if (after === undefined) {
      if (before !== undefined) removed.push(key);
    } else if (!same(before, after)) fields[key] = after;
  }

  const wasById = new Map(prev.tasks.map(t => [t.id, t]));
  const upsert = next.tasks.filter(t => !same(wasById.get(t.id), t));
  const order = next.tasks.map(t => t.id);
  const orderChanged = !same(
    prev.tasks.map(t => t.id),
    order,
  );

  const delta: BoardDelta = {};
  if (Object.keys(fields).length > 0) delta.fields = fields as Partial<BoardSnapshot>;
  if (removed.length > 0) delta.removed = removed;
  if (upsert.length > 0 || orderChanged) delta.tasks = { order, upsert };
  return delta.fields || delta.removed || delta.tasks ? delta : null;
}

/** `prev` with the delta folded in. Never mutates `prev` — the store holds it as one value. */
export function applyDelta(prev: BoardSnapshot, delta: BoardDelta): BoardSnapshot {
  const merged: BoardSnapshot = { ...prev, ...(delta.fields ?? {}) };
  for (const key of delta.removed ?? []) delete (merged as unknown as Record<string, unknown>)[key];
  if (!delta.tasks) return merged;
  const byId = new Map(prev.tasks.map(t => [t.id, t]));
  for (const task of delta.tasks.upsert) byId.set(task.id, task);
  // The ORDER is the list. An id the patch names but nobody sent a body for cannot be painted, and
  // is dropped rather than guessed at — it can only happen after a missed frame, which the version
  // check catches and answers with a full resync.
  return {
    ...merged,
    tasks: delta.tasks.order.map(id => byId.get(id)).filter((t): t is BoardTask => t !== undefined),
  };
}
