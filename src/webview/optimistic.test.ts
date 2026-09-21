import { describe, expect, it } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { type BoardSnapshot, type BoardTask, LanePhase } from '../shared/protocol.ts';
import { optimisticFor } from './optimistic.ts';
import { moveIntent, sortTasksForList } from './task-order.ts';

const task = (id: string, rank?: number): BoardTask => ({
  id,
  ask: id,
  state: 'open',
  ...(rank === undefined ? {} : { rank }),
});

const boardOf = (tasks: BoardTask[]): BoardSnapshot => ({ ...EMPTY_BOARD, tasks });

/** The ids in the order the Tasks tab paints them. */
const order = (snapshot: BoardSnapshot) => sortTasksForList(snapshot.tasks).map(t => t.id);

/** Move `id` one row the given way, exactly as the arrow does, and fold the guess over the board. */
function arrow(snapshot: BoardSnapshot, id: string, step: -1 | 1): BoardSnapshot {
  const sorted = sortTasksForList(snapshot.tasks);
  const intent = moveIntent(sorted, sorted.find(t => t.id === id)!, step);
  expect(intent).not.toBeNull();
  const apply = optimisticFor(intent!);
  expect(apply).toBeDefined();
  return apply!(snapshot);
}

describe('optimistic moveTask', () => {
  it('moves the row up one place, between the same two neighbours the server would use', () => {
    const before = boardOf([task('a', 1), task('b', 2), task('c', 3)]);
    expect(order(before)).toEqual(['a', 'b', 'c']);
    const after = arrow(before, 'c', -1);
    expect(order(after)).toEqual(['a', 'c', 'b']);
    // The midpoint rule of `prioritizeTask`: between `a` (1) and `b` (2).
    expect(after.tasks.find(t => t.id === 'c')?.rank).toBe(1.5);
  });

  it('moves the row down one place', () => {
    const before = boardOf([task('a', 1), task('b', 2), task('c', 3)]);
    expect(order(arrow(before, 'a', 1))).toEqual(['b', 'a', 'c']);
  });

  it('places above the first row when there is nothing before the anchor', () => {
    const after = arrow(boardOf([task('a', 1), task('b', 2)]), 'b', -1);
    expect(order(after)).toEqual(['b', 'a']);
    expect(after.tasks.find(t => t.id === 'b')?.rank).toBe(0);
  });

  it('gives an UNRANKED anchor a mark of its own, so the two rows land in the promised order', () => {
    // Unranked sorts last, so `b` is below `a`; moving `a` after `b` has to rank both.
    const before = boardOf([task('a', 1), task('b')]);
    expect(order(before)).toEqual(['a', 'b']);
    const after = arrow(before, 'a', 1);
    expect(order(after)).toEqual(['b', 'a']);
    const ranks = Object.fromEntries(after.tasks.map(t => [t.id, t.rank]));
    expect(ranks.b).toBeLessThan(ranks.a!);
  });

  it('leaves the board alone when the anchor is not on it', () => {
    const before = boardOf([task('a', 1)]);
    const apply = optimisticFor({ type: 'moveTask', taskId: 'a', before: 'ghost' })!;
    expect(apply(before)).toBe(before);
  });

  it('does not touch the snapshot it was given', () => {
    const before = boardOf([task('a', 1), task('b', 2)]);
    const snapshotOfBefore = JSON.stringify(before);
    arrow(before, 'b', -1);
    expect(JSON.stringify(before)).toBe(snapshotOfBefore);
  });
});

describe('optimistic setPaused', () => {
  it('flips the lane and its phases at once — it is host-local state and cannot be refused', () => {
    const running: BoardSnapshot = {
      ...EMPTY_BOARD,
      lane: { ...EMPTY_BOARD.lane, paused: false, task: LanePhase.working, workersAlive: 1 },
    };
    const paused = optimisticFor({ type: 'setPaused', paused: true })!(running);
    expect(paused.lane.paused).toBe(true);
    expect(paused.lane.task).toBe(LanePhase.paused);
    // A worker already running keeps running — that is exactly what `finishing` says.
    expect(paused.lane.finishing).toBe(true);

    const resumed = optimisticFor({ type: 'setPaused', paused: false })!(paused);
    expect(resumed.lane.paused).toBe(false);
    expect(resumed.lane.finishing).toBe(false);
  });
});

describe('optimistic acknowledgements', () => {
  it('takes the acknowledged note off the list at once', () => {
    const before: BoardSnapshot = {
      ...EMPTY_BOARD,
      notes: [
        { id: 'n111111', ask: 'a', answer: 'b' },
        { id: 'n222222', ask: 'c', answer: 'd' },
      ],
    };
    const after = optimisticFor({ type: 'acknowledgeNote', noteId: 'n111111' })!(before);
    expect(after.notes.map(n => n.id)).toEqual(['n222222']);
    expect(before.notes).toHaveLength(2);
  });
});

describe('optimistic settings writes', () => {
  const withDev = (dev: Partial<NonNullable<BoardSnapshot['dev']>>): BoardSnapshot => ({
    ...EMPTY_BOARD,
    dev: {
      guideCmd: 'guide',
      model: 'm',
      profiles: [],
      roles: [],
      activeProfile: '',
      ...dev,
    } as NonNullable<BoardSnapshot['dev']>,
  });

  it('replaces the binding for the role, leaving the other roles alone', () => {
    const before = withDev({ roles: [{ role: 'triage', profile: 'p1' }] });
    const after = optimisticFor({
      type: 'setRoleBinding',
      role: 'task',
      profile: 'p2',
      model: 'm2',
    })!(before);
    expect(after.dev!.roles).toEqual([
      { role: 'triage', profile: 'p1' },
      { role: 'task', profile: 'p2', model: 'm2' },
    ]);
  });

  it('switches the default account and removes a deleted profile', () => {
    const before = withDev({
      activeProfile: 'p1',
      profiles: [
        { name: 'p1', backend: 'claude' },
        { name: 'p2', backend: 'claude' },
      ] as NonNullable<BoardSnapshot['dev']>['profiles'],
    });
    expect(
      optimisticFor({ type: 'setActiveProfile', name: 'p2' })!(before).dev!.activeProfile,
    ).toBe('p2');
    const pruned = optimisticFor({ type: 'deleteProfile', name: 'p1' })!(before);
    expect(pruned.dev!.profiles.map(p => p.name)).toEqual(['p2']);
  });

  it('does nothing at all before the board has been read', () => {
    expect(optimisticFor({ type: 'setActiveProfile', name: 'p2' })!(EMPTY_BOARD)).toBe(EMPTY_BOARD);
  });
});

describe('what stays pessimistic', () => {
  it('never paints a stop as done — a stop is a request the worker may not honour yet', () => {
    expect(optimisticFor({ type: 'stopWorkers' })).toBeUndefined();
    expect(optimisticFor({ type: 'stopWorker', agent: 'x' })).toBeUndefined();
  });

  it('leaves the tracker-decided intents alone', () => {
    expect(optimisticFor({ type: 'boot' })).toBeUndefined();
  });

  it('moves ONLY the unprocessed tile for a capture — triage, not the webview, makes the task', () => {
    const before: BoardSnapshot = {
      ...EMPTY_BOARD,
      counts: { ...EMPTY_BOARD.counts, open: 3, unprocessed: 1 },
    };
    const after = optimisticFor({ type: 'createTask', ask: 'x' })!(before);
    expect(after.counts.unprocessed).toBe(2);
    expect(after.counts.open).toBe(3);
    expect(after.tasks).toEqual([]);
  });

  it('invents no count over one that has not been read', () => {
    expect(optimisticFor({ type: 'createTask', ask: 'x' })!(EMPTY_BOARD)).toBe(EMPTY_BOARD);
  });

  it('moves the same one tile for work filed from a note — it is the same door', () => {
    const before: BoardSnapshot = {
      ...EMPTY_BOARD,
      counts: { ...EMPTY_BOARD.counts, open: 3, unprocessed: 1 },
    };
    const after = optimisticFor({ type: 'createTaskFromNote', noteId: 'n1', ask: '' })!(before);
    expect(after.counts.unprocessed).toBe(2);
    // Triage writes the task, so nothing may be painted onto the list or the open count.
    expect(after.counts.open).toBe(3);
    expect(after.tasks).toEqual([]);
    // And the note stays on the board: filing work is not acknowledging the answer.
    expect(after.notes).toEqual(before.notes);
  });
});
