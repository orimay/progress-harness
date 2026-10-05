import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';
import {
  flattenTree,
  groupTasksForList,
  holdsInProgress,
  moveIntent,
  moveNeighbour,
  sortTasksForList,
  taskTree,
  type TaskFamily,
} from './task-order.ts';

/**
 * THE USER SETS THE ORDER OF THE QUEUE, from the list itself.
 *
 * Two things have to hold or the arrows lie: the list must be painted in the order the tracker
 * serves (rank included — it was previously sorted by state and age only), and an arrow must name
 * the neighbour the READER sees, since that anchor is the whole instruction sent to the tracker.
 */

const task = (over: Partial<BoardTask> & { id: string }): BoardTask => ({
  ask: `task ${over.id}`,
  state: 'open',
  createdAt: '2026-09-01T00:00:00Z',
  ...over,
});

const ids = (list: readonly BoardTask[]): string[] => list.map(t => t.id);

/** A family's nested rows in painted order — each row above its own subtasks — as `id@depth` under
 *  the family's root. */
const nested = (f: TaskFamily, at = 0): string[] =>
  f.children.flatMap(c => [`${c.root.id}@${at + c.depth}`, ...nested(c, at + c.depth)]);

describe('the tasks list is painted in the order the lane serves', () => {
  it('sorts marked tasks by rank, ahead of unmarked ones', () => {
    const sorted = sortTasksForList([
      task({ id: 'plain' }),
      task({ id: 'third', rank: 9 }),
      task({ id: 'first', rank: -1 }),
      task({ id: 'second', rank: 0.5 }),
    ]);
    expect(ids(sorted)).toEqual(['first', 'second', 'third', 'plain']);
  });

  it('separates ranks that the PRINTED priority would round together', () => {
    // Two midpoint placements into one gap: `priority` prints both as "0.01", so sorting the
    // printed form would tie them and an arrow would appear to do nothing.
    const sorted = sortTasksForList([
      task({ id: 'later', rank: 0.0117, priority: '0.01' }),
      task({ id: 'sooner', rank: 0.0078, priority: '0.01' }),
    ]);
    expect(ids(sorted)).toEqual(['sooner', 'later']);
  });

  it('keeps state ahead of rank — a done task never outranks running work', () => {
    const sorted = sortTasksForList([
      task({ id: 'finished', state: 'done', rank: -50 }),
      task({ id: 'running', state: 'in_progress' }),
    ]);
    expect(ids(sorted)).toEqual(['running', 'finished']);
  });

  it('falls back to newest-first when nothing is ranked', () => {
    const sorted = sortTasksForList([
      task({ id: 'older', createdAt: '2026-09-01T00:00:00Z' }),
      task({ id: 'newer', createdAt: '2026-09-17T00:00:00Z' }),
    ]);
    expect(ids(sorted)).toEqual(['newer', 'older']);
  });
});

describe('an arrow names the row the reader sees next to this one', () => {
  const list = sortTasksForList([
    task({ id: 'a', rank: 1 }),
    task({ id: 'b', rank: 2 }),
    task({ id: 'c', rank: 3 }),
  ]);

  it('up places the task BEFORE the row above it', () => {
    expect(moveIntent(list, list[1], -1)).toEqual({ type: 'moveTask', taskId: 'b', before: 'a' });
  });

  it('down places the task AFTER the row below it', () => {
    expect(moveIntent(list, list[1], 1)).toEqual({ type: 'moveTask', taskId: 'b', after: 'c' });
  });

  it('offers no move at the ends of the list', () => {
    expect(moveIntent(list, list[0], -1)).toBeNull();
    expect(moveIntent(list, list[2], 1)).toBeNull();
  });

  it('top places the task BEFORE the first sibling, bottom AFTER the last', () => {
    expect(moveIntent(list, list[2], -1, true)).toEqual({
      type: 'moveTask',
      taskId: 'c',
      before: 'a',
    });
    expect(moveIntent(list, list[0], 1, true)).toEqual({ type: 'moveTask', taskId: 'a', after: 'c' });
    expect(moveIntent(list, list[0], -1, true)).toBeNull();
    expect(moveIntent(list, list[2], 1, true)).toBeNull();
  });

  it('top and bottom stop at the group edge and skip rows that are not siblings', () => {
    const mixed = sortTasksForList([
      task({ id: 'a', rank: 1 }),
      task({ id: 'kid', rank: 2, parent: { id: 'a', summary: 'task a' } }),
      task({ id: 'b', rank: 3 }),
      task({ id: 'c', rank: 4 }),
      task({ id: 'done-one', state: 'done' }),
    ]);
    expect(moveNeighbour(mixed, mixed.find(t => t.id === 'c')!, -1, true)?.id).toBe('a');
    expect(moveNeighbour(mixed, mixed.find(t => t.id === 'a')!, 1, true)?.id).toBe('c');
  });

  it('never moves a task across a state boundary', () => {
    // `open` last in its group, `done` directly below it: a placement between the two groups is
    // one nothing honours, so there is no neighbour to anchor to.
    const mixed = sortTasksForList([
      task({ id: 'open-one' }),
      task({ id: 'done-one', state: 'done' }),
    ]);
    expect(moveNeighbour(mixed, mixed[0], 1)).toBeUndefined();
    expect(moveIntent(mixed, mixed[0], 1)).toBeNull();
    expect(moveIntent(mixed, mixed[1], -1)).toBeNull();
  });
});

/**
 * A HEADING PER RUN OF ROWS, CUT WHERE THE ARROWS ALREADY STOP.
 *
 * The list was sorted into these groups from the start and painted as one flat column, so a done
 * task sat among work that is ready to pick up and an arrow disabled at a group edge looked broken
 * — nothing on screen drew the edge. The two halves asserted here are the two that make the
 * heading honest: the words name the group and count it, and the cuts land exactly where
 * `moveNeighbour` refuses to move a task.
 */
describe('the list is painted as headed groups', () => {
  it('heads each run with the group name and the number of tasks in it', () => {
    const groups = groupTasksForList([
      task({ id: 'done-one', state: 'done' }),
      task({ id: 'open-one' }),
      task({ id: 'running', state: 'in_progress' }),
      task({ id: 'open-two' }),
    ]);
    expect(groups.map(g => [g.label, g.tasks.length])).toEqual([
      ['In progress', 1],
      ['Open', 2],
      ['Done', 1],
    ]);
  });

  it('every heading carries a sentence saying what the group is', () => {
    for (const g of groupTasksForList([
      task({ id: 'a', state: 'in_progress' }),
      task({ id: 'b', state: 'validating' }),
      task({ id: 'c' }),
      task({ id: 'd', state: 'blocked' }),
      task({ id: 'e', state: 'open', stateRaw: 'questions' }),
      task({ id: 'f', state: 'done' }),
    ])) {
      expect(g.title.length, `"${g.label}" has no explanation`).toBeGreaterThan(24);
      // The complaint this grouping answers is an arrow that goes dead for no visible reason, so
      // the edge it stops at explains itself on hover.
      expect(g.title, `"${g.label}" does not say where the arrows stop`).toContain('Reorder arrows');
    }
  });

  it('keeps states that share a group under ONE heading', () => {
    // `questions` and `feedback` are one group, and so are `done` and `archived`: an arrow moves
    // freely between them, so a heading between them would draw a boundary that is not there.
    const groups = groupTasksForList([
      task({ id: 'q', state: 'open', stateRaw: 'questions' }),
      task({ id: 'fb', state: 'open', stateRaw: 'feedback' }),
      task({ id: 'd', state: 'done' }),
      task({ id: 'ar', state: 'done', stateRaw: 'archived' }),
    ]);
    expect(groups.map(g => [g.label, g.tasks.length])).toEqual([
      ['Parked', 2],
      ['Done', 2],
    ]);
  });

  it('reads back as the order the arrows are computed against', () => {
    const tasks = [
      task({ id: 'done-one', state: 'done' }),
      task({ id: 'open-one', rank: 2 }),
      task({ id: 'running', state: 'in_progress' }),
      task({ id: 'open-two', rank: 1 }),
    ];
    expect(ids(groupTasksForList(tasks).flatMap(g => g.tasks))).toEqual(ids(sortTasksForList(tasks)));
  });

  it('starts a new group exactly where an arrow goes disabled', () => {
    const tasks = [
      task({ id: 'running', state: 'in_progress' }),
      task({ id: 'open-one', rank: 1 }),
      task({ id: 'open-two', rank: 2 }),
      task({ id: 'parked', state: 'open', stateRaw: 'questions' }),
      task({ id: 'done-one', state: 'done' }),
    ];
    const groups = groupTasksForList(tasks);
    const sorted = groups.flatMap(g => g.tasks);
    // The row each group STARTS with is the one whose up-arrow has nowhere to go, and the row it
    // ENDS with is the one whose down-arrow has nowhere to go. Nothing in between is dead.
    const firsts = new Set(groups.map(g => g.tasks[0]?.id));
    const lasts = new Set(groups.map(g => g.tasks.at(-1)?.id));
    for (const t of sorted) {
      expect(moveNeighbour(sorted, t, -1) === undefined, `up arrow on ${t.id}`).toBe(
        firsts.has(t.id),
      );
      expect(moveNeighbour(sorted, t, 1) === undefined, `down arrow on ${t.id}`).toBe(
        lasts.has(t.id),
      );
    }
  });
});

describe('the host turns that anchor into a tracker placement', () => {
  const host = readFileSync(resolve(import.meta.dirname, '../extension/index.ts'), 'utf8');

  it('routes a move through the `prioritize` step page, never a raw rank', () => {
    expect(host).toContain("case 'moveTask':");
    expect(host).toContain("page: 'prioritize'");
    // The anchor is passed straight through; the page computes the midpoint rank.
    expect(host).toContain('...(before ? { before } : {})');
    expect(host).toContain('...(after ? { after } : {})');
  });

  it('repaints the board after the move, so the row lands where it was dropped', () => {
    expect(host).toContain('moveTask(msg.taskId, msg.before, msg.after).then(queueSnapshotPush)');
  });
});

/**
 * USER REPORT, 2026-09-26: "it must be visible on Tasks page that children are children of a
 * parent task … while keeping unrelated tasks more spaced out". The tab draws what these return:
 * each family as one block, its subtasks indented on a rail under it. Siblings keep the order work
 * is picked (USER REPORT, 2026-10-02), read off the first row of each subtree.
 */
describe('subtasks are drawn as a tree under their parent', () => {
  const parentRef = (id: string) => ({ id, summary: `task ${id}` });
  const tasks = [
    task({ id: 'other', rank: 1, serveIndex: 4 }),
    task({ id: 'kid-b', rank: 3, parent: parentRef('umbrella'), serveIndex: 2 }),
    task({ id: 'umbrella', rank: 2, serveIndex: 3 }),
    task({ id: 'grandkid', rank: 0, parent: parentRef('kid-a'), serveIndex: 0 }),
    task({ id: 'kid-a', rank: 2.5, parent: parentRef('umbrella'), serveIndex: 1 }),
    task({ id: 'checking-kid', state: 'validating', parent: parentRef('umbrella'), serveIndex: 5 }),
  ];

  it('paints the serve order, children before the parent they lead into', () => {
    const open = groupTasksForList(tasks).find(g => g.label === 'Open')!;
    expect(ids(open.tasks)).toEqual(['grandkid', 'kid-a', 'kid-b', 'umbrella', 'other']);
  });

  it('nests every row under its parent, siblings in the order of the first row in their subtree', () => {
    const tree = taskTree(tasks);
    expect(tree.map(f => [f.root.id, nested(f)])).toEqual([
      ['umbrella', ['kid-a@1', 'grandkid@2', 'kid-b@1', 'checking-kid@1']],
      ['other', []],
    ]);
    expect(ids(flattenTree(tree))).toEqual(['umbrella', 'kid-a', 'grandkid', 'kid-b', 'checking-kid', 'other']);
  });

  it('nests a child served apart from its parent under it all the same', () => {
    const apart = [
      task({ id: 'kid', parent: parentRef('parent'), serveIndex: 0 }),
      task({ id: 'between', serveIndex: 1 }),
      task({ id: 'parent', serveIndex: 2 }),
    ];
    expect(taskTree(apart).map(f => [f.root.id, f.children.length])).toEqual([
      ['parent', 1],
      ['between', 0],
    ]);
  });

  it('makes a child a root of its own when a filter hid its parent', () => {
    const shown = sortTasksForList(tasks.filter(t => t.id === 'kid-a' || t.id === 'grandkid'));
    expect(taskTree(shown).map(f => f.root.id)).toEqual(['kid-a']);
  });

  /**
   * USER REPORT, 2026-10-05: `Reset --leading-*` sits under FD3, which is done
   * and so not in the Open list, under FOUNDATIONS, under the Storybook audit. It painted flat
   * beside FOUNDATIONS because the walk up stopped at the absent FD3.
   */
  it('draws every row at its true depth when levels between it and a shown ancestor are absent', () => {
    const tree = taskTree([
      task({ id: 'reset', parent: parentRef('fd3'), ancestors: ['fd3', 'foundations', 'audit'], serveIndex: 0 }),
      task({ id: 'fd12', parent: parentRef('foundations'), ancestors: ['foundations', 'audit'], serveIndex: 1 }),
      task({ id: 'fd13', parent: parentRef('foundations'), ancestors: ['foundations', 'audit'], serveIndex: 2 }),
      task({ id: 'foundations', parent: parentRef('audit'), ancestors: ['audit'], serveIndex: 3 }),
      task({ id: 'audit', serveIndex: 4 }),
    ]);
    expect(tree.map(f => [f.root.id, nested(f)])).toEqual([
      ['audit', ['foundations@1', 'reset@3', 'fd12@2', 'fd13@2']],
    ]);
  });

  it('nests under the root at the full depth when the middle level is absent too', () => {
    const tree = taskTree([
      task({ id: 'reset', parent: parentRef('fd3'), ancestors: ['fd3', 'foundations', 'audit'], serveIndex: 0 }),
      task({ id: 'fd12', parent: parentRef('foundations'), ancestors: ['foundations', 'audit'], serveIndex: 1 }),
      task({ id: 'audit', serveIndex: 2 }),
    ]);
    expect(tree.map(f => [f.root.id, nested(f)])).toEqual([['audit', ['reset@3', 'fd12@2']]]);
  });

  it('moves a task only among its siblings', () => {
    const sorted = flattenTree(taskTree(tasks));
    const byId = (id: string) => sorted.find(t => t.id === id)!;
    expect(moveNeighbour(sorted, byId('kid-a'), -1)).toBeUndefined();
    expect(moveNeighbour(sorted, byId('kid-a'), 1)?.id).toBe('kid-b');
    expect(moveNeighbour(sorted, byId('kid-b'), -1)?.id).toBe('kid-a');
    // The next sibling is in another state: the arrow stops.
    expect(moveNeighbour(sorted, byId('kid-b'), 1)).toBeUndefined();
    expect(moveNeighbour(sorted, byId('umbrella'), -1)).toBeUndefined();
    expect(moveNeighbour(sorted, byId('umbrella'), 1)?.id).toBe('other');
    expect(moveNeighbour(sorted, byId('other'), -1)?.id).toBe('umbrella');
  });
});

describe('an open task the router cannot reach yet is painted under Blocked', () => {
  it('moves a held open task out of Open, keeping its serve position there', () => {
    const groups = groupTasksForList([
      task({ id: 'ready', serveIndex: 0 }),
      task({ id: 'held-late', serveIndex: 3, held: true }),
      task({ id: 'held-early', serveIndex: 2, held: true }),
    ]);
    expect(groups.map(g => [g.label, ids(g.tasks)])).toEqual([
      ['Open', ['ready']],
      ['Blocked', ['held-early', 'held-late']],
    ]);
  });
});

/**
 * USER MESSAGE msg:sanpyhqka2a8umzrkhe9: "in progress -> open -> blocked -> done … I can't see why
 * the current task is not progressing, since blocked subitems are moved out to a separate list".
 * One tree: a subtask stays under its parent whatever state either is in, and trees come in the
 * order of the first state they hold.
 */
describe('the Tasks tab is one tree in progress, open, blocked, done', () => {
  const parentRef = (id: string) => ({ id, summary: `task ${id}` });

  it('orders the groups in progress, then open, then blocked, then done', () => {
    const groups = groupTasksForList([
      task({ id: 'done-one', state: 'done', serveIndex: 0 }),
      task({ id: 'held', held: true, serveIndex: 1 }),
      task({ id: 'blocked', state: 'blocked', serveIndex: 2 }),
      task({ id: 'open-one', serveIndex: 3 }),
      task({ id: 'running', state: 'in_progress', serveIndex: 4 }),
    ]);
    expect(groups.map(g => [g.label, ids(g.tasks)])).toEqual([
      ['In progress', ['running']],
      ['Open', ['open-one']],
      ['Blocked', ['held', 'blocked']],
      ['Done', ['done-one']],
    ]);
    expect(ids(flattenTree(taskTree(groups.flatMap(g => g.tasks))))).toEqual([
      'running',
      'open-one',
      'held',
      'blocked',
      'done-one',
    ]);
  });

  it('keeps a running task in progress even while its subtasks hold it', () => {
    const [group] = groupTasksForList([task({ id: 'running', state: 'in_progress', held: true })]);
    expect(group.label).toBe('In progress');
  });

  it('keeps a blocked subtask under its running parent, and that tree first', () => {
    const tree = taskTree([
      task({ id: 'open-one', serveIndex: 0 }),
      task({ id: 'stuck', held: true, parent: parentRef('running'), serveIndex: 1 }),
      task({ id: 'running', state: 'in_progress', serveIndex: 2 }),
    ]);
    expect(tree.map(f => [f.root.id, nested(f)])).toEqual([
      ['running', ['stuck@1']],
      ['open-one', []],
    ]);
    expect(tree.map(holdsInProgress)).toEqual([true, false]);
  });

  it('paints a running subtask in its tree place, its findings under it', () => {
    const tree = taskTree([
      task({ id: 'other', serveIndex: 4 }),
      task({ id: 'epic', serveIndex: 3 }),
      task({ id: 'running-sub', state: 'in_progress', parent: parentRef('epic'), serveIndex: 2 }),
      task({ id: 'finding', parent: parentRef('running-sub'), serveIndex: 0 }),
      task({ id: 'open-sub', parent: parentRef('epic'), serveIndex: 1 }),
      task({ id: 'done-one', state: 'done' }),
    ]);
    expect(tree.map(f => [f.root.id, nested(f)])).toEqual([
      ['epic', ['running-sub@1', 'finding@2', 'open-sub@1']],
      ['other', []],
      ['done-one', []],
    ]);
  });
});
