// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BoardAgent } from '../shared/protocol.ts';
import { applyWorkerUpdate, liveAgents, onAgentsChanged, resetAgents } from './agents.ts';
import { createSnapshotPusher } from './snapshot-pusher.ts';

/**
 * AN AGENT TRANSITION IS NOT A TRACKER WRITE.
 *
 * Every other board surface repaints off the board's live subscription over the tracker tables
 * (`BOARD_TABLES`, src/tracker/watch.ts). The workers list cannot: which workers exist, what lane
 * each is on and whether it is still alive is in-process state in `agents.ts`, so no live query
 * can fire for it. Before this, the only thing that repainted a lane badge was the ONE call site
 * of `applyWorkerUpdate` also calling `queueSnapshotPush` by hand — correct today, and a forgotten
 * line away from a badge that sits stale until some unrelated tracker write happens to repaint it.
 *
 * These drive a real transition through `applyWorkerUpdate` with NO tracker anywhere near it (the
 * pusher's run below only reads the registry) and assert the push happened and carried the new
 * state. The last case is a source guard, because the subscription it protects is made in
 * `activate` in `index.ts`, which imports `vscode` and cannot be loaded here.
 */

/** The board's real pump, with the tracker read replaced by "what would this snapshot carry?". */
function boardStub(): { pushed: BoardAgent[][]; settle: () => Promise<void> } {
  const pushed: BoardAgent[][] = [];
  const inflight: Promise<void>[] = [];
  const { push } = createSnapshotPusher(async () => {
    pushed.push(liveAgents());
  });
  onAgentsChanged(() => {
    inflight.push(push());
  });
  return {
    pushed,
    settle: async () => {
      await Promise.all(inflight);
    },
  };
}

beforeEach(() => {
  resetAgents();
});
afterEach(() => {
  resetAgents();
});

describe('a worker transition repaints the board by itself', () => {
  it('pushes a snapshot carrying the new agent state, off the transition alone', async () => {
    const board = boardStub();

    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'starting',
      message: 'spawning',
      taskId: 'task:abc123',
    });
    await board.settle();

    expect(board.pushed).toHaveLength(1);
    expect(board.pushed[0]).toMatchObject([
      { name: 'worker-task', role: 'task', alive: true, briefed: 'spawning', taskId: 'abc123' },
    ]);

    // The transition that used to be the stale one: the run ends, and nothing else on the board
    // changed to carry the news.
    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'returned',
      message: 'done (42s)',
    });
    await board.settle();

    expect(board.pushed).toHaveLength(2);
    expect(board.pushed[1]).toMatchObject([
      { name: 'worker-task', alive: false, briefed: 'done (42s)' },
    ]);
  });

  it('repaints for a lane that appears mid-session, with no call site of its own', async () => {
    const board = boardStub();

    applyWorkerUpdate({
      agent: 'worker-validate',
      lane: 'validate',
      state: 'working',
      message: 'checking',
    });
    await board.settle();

    expect(board.pushed.at(-1)).toMatchObject([
      { name: 'worker-validate', role: 'validate', alive: true },
    ]);
  });

  it('stops pushing once the subscriber is dropped', async () => {
    const pushes: string[] = [];
    const { push } = createSnapshotPusher(async () => {
      pushes.push('run');
    });
    const off = onAgentsChanged(() => {
      void push();
    });

    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'starting',
      message: 'spawning',
    });
    await push();
    expect(pushes.length).toBeGreaterThan(0);

    const before = pushes.length;
    off();
    applyWorkerUpdate({ agent: 'worker-task', lane: 'task', state: 'returned', message: 'done' });
    await Promise.resolve();
    expect(pushes).toHaveLength(before);
  });

  it('is subscribed by the host, so no call site has to remember the push', () => {
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    // The subscription itself, and the repaint it drives. `activate` makes it; `resetAgents` in
    // `deactivate` drops it.
    expect(src).toContain('onAgentsChanged(() => {');
    expect(src).toMatch(/onAgentsChanged\(\(\) => \{[^}]*withLiveAgents\([\s\S]*?void queueSnapshotPush\(\);\s*\}\);/);
  });
});
