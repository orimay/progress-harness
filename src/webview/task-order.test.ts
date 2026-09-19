import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';
import { moveIntent, moveNeighbour, sortTasksForList } from './task-order.ts';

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
