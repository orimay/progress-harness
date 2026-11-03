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
    const shown = withLiveAgents(firstBoard, ROOT, now)!;
    expect(workers(shown)).toMatchObject({ triaging: 0, active: 1, validating: 1 });
    expect(workers(firstBoard)).toMatchObject({ triaging: 1, active: 0, validating: 0 });
  });

  it('keeps the rest of the board as it was', () => {
    const shown = withLiveAgents(firstBoard, ROOT, [])!;
    expect({ ...shown, agents: firstBoard.agents }).toEqual(firstBoard);
  });

  it('paints nothing over another folder’s board or when no board was read yet', () => {
    expect(withLiveAgents(firstBoard, '/p/other', [])).toBeNull();
    expect(withLiveAgents(undefined, ROOT, [])).toBeNull();
  });
});
