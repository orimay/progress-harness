import { describe, expect, it } from 'vitest';
import { applyDelta } from '../shared/board-delta.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import type { BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { createFrameSender } from './board-frames.ts';

const task = (id: string, ask: string): BoardTask => ({ id, ask, state: 'open' });

const board = (tasks: BoardTask[], open: null | number = 1): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  counts: { ...EMPTY_BOARD.counts, open },
  tasks,
});

describe('the frames one webview is sent', () => {
  it('starts with a whole snapshot — a new reader has no base to patch', () => {
    const sender = createFrameSender();
    const first = sender.next(board([task('a', 'one')]));
    expect(first).toMatchObject({ type: 'snapshot', version: 1 });
  });

  it('sends nothing at all when nothing moved', () => {
    const sender = createFrameSender();
    const snapshot = board([task('a', 'one')]);
    sender.next(snapshot);
    expect(sender.next(board([task('a', 'one')]))).toBeNull();
  });

  it('sends only the task that changed, not the whole list', () => {
    const sender = createFrameSender();
    sender.next(board([task('a', 'one'), task('b', 'two')]));
    const frame = sender.next(board([task('a', 'one'), task('b', 'two — edited')]));
    expect(frame).toMatchObject({ type: 'patch', version: 2 });
    const delta = (frame as { delta: import('../shared/board-delta.ts').BoardDelta }).delta;
    expect(delta.tasks?.upsert.map(t => t.id)).toEqual(['b']);
    expect(delta.tasks?.order).toEqual(['a', 'b']);
  });

  it('patches fold back into exactly the snapshot the host holds', () => {
    const sender = createFrameSender();
    const first = board([task('a', 'one'), task('b', 'two')]);
    sender.next(first);
    const second = board([task('b', 'two'), task('c', 'three')], 7);
    const frame = sender.next(second) as { delta: import('../shared/board-delta.ts').BoardDelta };
    expect(applyDelta(first, frame.delta)).toEqual(second);
  });

  it('answers with a whole snapshot again after a reset — the resync path', () => {
    const sender = createFrameSender();
    sender.next(board([task('a', 'one')]));
    sender.reset();
    expect(sender.next(board([task('a', 'one')]))).toMatchObject({
      type: 'snapshot',
      version: 2,
    });
  });
});
