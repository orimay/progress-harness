import { describe, expect, it } from 'vitest';
import type { BoardAgent, BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { flowNodes, layoutFor } from '../webview/flow-graph.ts';
import { withLiveAgents } from './agents-repaint.ts';

const ROOT = '/p/progress-harness';
const agent = (a: Partial<BoardAgent> & Pick<BoardAgent, 'role' | 'alive'>): BoardAgent => ({
  name: `guide-${a.role}-worker`,
  briefed: null,
  root: ROOT,
  ...a,
});
const workers = (snap: BoardSnapshot) =>
  Object.fromEntries(flowNodes(snap, layoutFor({ height: 720, width: 1058 })).map(n => [n.id, n.data.workers]));

// The first board after a reload: read while a triage run was still going, before the adopted
// workers were reported.
const firstBoard: BoardSnapshot = {
  ...EMPTY_BOARD,
  root: ROOT,
  agents: [agent({ role: 'triage', alive: true, message: { id: 'message:m1' } })],
};

describe('after a reload the flow shows the workers running now, not the first board’s', () => {
  it('lists the adopted task and validate runs and no triage run once triage is idle', () => {
    const now = [
      agent({ role: 'triage', alive: false }),
      agent({ role: 'task', alive: true, taskId: 'task:a' }),
      agent({ role: 'validate', alive: true, taskId: 'task:b' }),
    ];
    const shown = withLiveAgents(firstBoard, ROOT, now, EMPTY_BOARD);
    expect(workers(shown)).toMatchObject({ triaging: 0, active: 1, validating: 1 });
    expect(workers(firstBoard)).toMatchObject({ triaging: 1, active: 0, validating: 0 });
  });

  it('keeps the rest of the board as it was', () => {
    const shown = withLiveAgents(firstBoard, ROOT, [], EMPTY_BOARD);
    expect({ ...shown, agents: firstBoard.agents }).toEqual(firstBoard);
  });

  it('before any board of the folder is read, repaints the not-yet-read frame with the workers', () => {
    const pending: BoardSnapshot = { ...EMPTY_BOARD, root: ROOT, trackerPending: true, agents: [] };
    const now = [
      agent({ role: 'task', alive: true, taskId: 'task:a' }),
      agent({ role: 'validate', alive: true, taskId: 'task:b' }),
    ];
    for (const last of [undefined, { ...firstBoard, root: '/p/other' }]) {
      const shown = withLiveAgents(last, ROOT, now, pending);
      expect(shown.root).toBe(ROOT);
      expect(shown.trackerPending).toBe(true);
      expect(workers(shown)).toMatchObject({ triaging: 0, active: 1, validating: 1 });
    }
  });
});
