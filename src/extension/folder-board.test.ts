import { describe, expect, it } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { failedBoard, mayPaint, switchBoard } from './folder-board.ts';

/**
 * A FOLDER SWITCH, frame by frame, the way the host posts them: the switch paints at once, then
 * reads finish — the folder left behind's among them — and one may fail. After every step the
 * board painted may hold only the active folder's data.
 */

const A = '/work/a';
const B = '/work/b';

/** What a read of `root` returns: its own tasks and inbox messages. */
function read(root: string): BoardSnapshot {
  return {
    ...EMPTY_BOARD,
    connected: true,
    root,
    tasks: [{ id: `${root}:task`, ask: `a task of ${root}`, state: 'open', origin: 'user' }],
    inbox: [{ id: `${root}:msg`, text: `a message of ${root}`, author: 'user', state: 'waiting' }],
  };
}

/** The host's still-reading board for `root` (`trackerPendingSnapshot`), tab strip included. */
function pending(root: string): BoardSnapshot {
  return {
    ...EMPTY_BOARD,
    trackerPending: true,
    root,
    tabs: [{ root, name: root, renamed: false, preview: false, active: true, working: false, supervised: false, questions: 0, answers: 0 }],
    error: null,
  };
}

/** Every id and word the board carries — none may name the other folder. */
const content = (b: BoardSnapshot) =>
  JSON.stringify([b.root, b.tasks, b.inbox ?? [], b.questions, b.notes, b.findings]);

/** The host between switches: the active folder, each folder's last read, what is on screen. */
function host() {
  const last = new Map<string, BoardSnapshot>();
  let active = A;
  let painted: BoardSnapshot = pending(A);
  return {
    painted: () => painted,
    switchTo(root: string) {
      active = root;
      painted = switchBoard(last.get(root), pending(root));
    },
    readLands(snap: BoardSnapshot) {
      last.set(snap.root!, snap);
      if (mayPaint(snap, active)) painted = snap;
    },
    readFails(message: string) {
      painted = failedBoard(last.get(active), pending(active), message);
    },
  };
}

describe('switching folder tabs', () => {
  it('a first switch to a folder paints that folder blank at once, never the one left', () => {
    const h = host();
    h.readLands(read(A));
    expect(content(h.painted())).toContain(`${A}:task`);
    h.switchTo(B);
    expect(h.painted().root).toBe(B);
    expect(h.painted().trackerPending).toBe(true);
    expect(content(h.painted())).not.toContain(A);
  });

  it("the left folder's read finishing after the switch is not painted", () => {
    const h = host();
    h.readLands(read(A));
    h.switchTo(B);
    h.readLands(read(A));
    expect(content(h.painted())).not.toContain(A);
    h.readLands(read(B));
    expect(h.painted().tasks.map(t => t.id)).toEqual([`${B}:task`]);
    expect(h.painted().inbox?.map(m => m.id)).toEqual([`${B}:msg`]);
    h.readLands(read(A));
    expect(content(h.painted())).not.toContain(A);
  });

  it("a failed read of a folder never read paints its blank board with the reason, not the other folder's", () => {
    const h = host();
    h.readLands(read(A));
    h.switchTo(B);
    h.readFails('tracker did not answer');
    expect(h.painted().root).toBe(B);
    expect(h.painted().error).toBe('tracker did not answer');
    expect(h.painted().trackerPending).toBeUndefined();
    expect(h.painted().connected).toBe(false);
    expect(content(h.painted())).not.toContain(A);
  });

  it('a failed read of a folder already read keeps its own last read, with the reason', () => {
    const h = host();
    h.readLands(read(A));
    h.switchTo(B);
    h.readLands(read(B));
    h.readFails('tracker did not answer');
    expect(h.painted().tasks.map(t => t.id)).toEqual([`${B}:task`]);
    expect(h.painted().error).toBe('tracker did not answer');
    expect(content(h.painted())).not.toContain(A);
  });

  it('switching back paints the folder its own last read, with the tab strip as it is now', () => {
    const h = host();
    h.readLands(read(A));
    h.switchTo(B);
    h.readLands(read(B));
    h.switchTo(A);
    expect(h.painted().tasks.map(t => t.id)).toEqual([`${A}:task`]);
    expect(h.painted().tabs?.[0]?.root).toBe(A);
    expect(content(h.painted())).not.toContain(B);
  });
});
