import { describe, expect, it } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { preloadFolders, switchBoard } from './folder-board.ts';

/**
 * BACKGROUND PRELOAD: once the opened folder has painted, every other tab is read without being
 * switched to, so a later switch paints its board at once — not the still-reading one.
 */

const A = '/work/a';
const B = '/work/b';
const C = '/work/c';

function board(root: string, trackerPending = false): BoardSnapshot {
  return {
    ...EMPTY_BOARD,
    root,
    trackerPending,
    tasks: trackerPending
      ? []
      : [{ id: `${root}:t`, ask: 'x', state: 'open', origin: 'user' }],
  };
}

describe('preloadFolders', () => {
  it('reads every folder but the opened one, then a switch shows its content with no loading state', async () => {
    const last = new Map<string, BoardSnapshot>();
    const read: string[] = [];
    await preloadFolders([A, B, C], A, async root => {
      read.push(root);
      last.set(root, board(root));
    });
    expect([...read].sort()).toEqual([B, C]);
    for (const root of [B, C]) {
      const shown = switchBoard(last.get(root), board(root, true));
      expect(shown.trackerPending).toBeFalsy();
      expect(shown.tasks.map(t => t.id)).toEqual([`${root}:t`]);
    }
  });

  it('reads one folder at a time and never blocks the caller', async () => {
    let running = 0;
    let peak = 0;
    let started = 0;
    const done = preloadFolders([A, B, C], A, async () => {
      started += 1;
      running += 1;
      peak = Math.max(peak, running);
      await new Promise(r => setTimeout(r, 5));
      running -= 1;
    });
    expect(started).toBe(0);
    await done;
    expect(peak).toBe(1);
  });

  it('one failing folder does not stop the rest', async () => {
    const read: string[] = [];
    await preloadFolders([A, B, C], A, async root => {
      read.push(root);
      if (root === B) throw new Error('boom');
    });
    expect(read).toContain(C);
  });

  it('nothing to read when only the opened folder is a tab', async () => {
    const read: string[] = [];
    await preloadFolders([A], A, async root => void read.push(root));
    expect(read).toEqual([]);
  });
});
