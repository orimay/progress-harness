import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, BoardTask } from './protocol.ts';
import { applyDelta, diffSnapshots } from './board-delta.ts';
import { EMPTY_BOARD } from './empty-board.ts';

const task = (id: string, ask: string): BoardTask => ({ id, ask, state: 'open' });
const board = (tasks: BoardTask[], extra: Partial<BoardSnapshot> = {}): BoardSnapshot => ({
  ...EMPTY_BOARD,
  tasks,
  ...extra,
});

describe('what a delta carries', () => {
  it('is null when the two snapshots are the same — nothing worth a frame', () => {
    expect(diffSnapshots(board([task('a', 'one')]), board([task('a', 'one')]))).toBeNull();
  });

  it('leaves the bodies of unchanged tasks out entirely', () => {
    const big = { ...task('a', 'x'.repeat(5_000)) };
    const delta = diffSnapshots(
      board([big, task('b', 'two')]),
      board([big, task('b', 'two — edited')]),
    )!;
    expect(delta.tasks!.upsert).toEqual([task('b', 'two — edited')]);
    expect(JSON.stringify(delta).length).toBeLessThan(1_000);
  });

  it('says a task is gone by leaving it out of the order, with no body to send', () => {
    const delta = diffSnapshots(
      board([task('a', 'one'), task('b', 'two')]),
      board([task('b', 'two')]),
    )!;
    expect(delta.tasks!.order).toEqual(['b']);
    expect(delta.tasks!.upsert).toEqual([]);
  });

  it('carries a reorder even when no body changed', () => {
    const delta = diffSnapshots(
      board([task('a', 'one'), task('b', 'two')]),
      board([task('b', 'two'), task('a', 'one')]),
    )!;
    expect(delta.tasks!.order).toEqual(['b', 'a']);
    expect(delta.tasks!.upsert).toEqual([]);
  });

  it('carries a changed field whole', () => {
    const delta = diffSnapshots(
      board([], { counts: { ...EMPTY_BOARD.counts, open: 1 } }),
      board([], { counts: { ...EMPTY_BOARD.counts, open: 2 } }),
    )!;
    expect(delta.fields!.counts!.open).toBe(2);
    expect(delta.tasks).toBeUndefined();
  });
});

describe('folding a delta back', () => {
  const cases: [string, BoardSnapshot, BoardSnapshot][] = [
    ['a task edited', board([task('a', 'one')]), board([task('a', 'two')])],
    ['a task added', board([task('a', 'one')]), board([task('a', 'one'), task('b', 'two')])],
    ['a task removed', board([task('a', 'one'), task('b', 'two')]), board([task('b', 'two')])],
    ['a reorder', board([task('a', '1'), task('b', '2')]), board([task('b', '2'), task('a', '1')])],
    [
      'a count and a lane change',
      board([], { counts: { ...EMPTY_BOARD.counts, open: 1 } }),
      board([], {
        counts: { ...EMPTY_BOARD.counts, open: 4 },
        lane: { ...EMPTY_BOARD.lane, paused: false },
      }),
    ],
    // The boot sequence: a settings-only frame, then the tracker's board, which has no such key.
    ['the tracker answering the first read', board([], { trackerPending: true }), board([])],
    ['an error clearing', board([], { error: 'tracker did not answer' }), board([])],
  ];

  // The property that makes patching safe at all: the reader ends up holding EXACTLY what the host
  // holds, never "close enough". Through JSON, as `postMessage` carries it: a key the host dropped
  // must not survive on the reader because the transport dropped an `undefined`.
  const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  for (const [name, before, after] of cases) {
    it(`reproduces the host's snapshot exactly — ${name}`, () => {
      const folded = applyDelta(before, overTheWire(diffSnapshots(before, after)!));
      expect(JSON.stringify(folded)).toBe(JSON.stringify(after));
    });
  }

  it('does not touch the snapshot it was given', () => {
    const before = board([task('a', 'one')]);
    const frozen = JSON.stringify(before);
    applyDelta(before, diffSnapshots(before, board([task('a', 'two')]))!);
    expect(JSON.stringify(before)).toBe(frozen);
  });
});
