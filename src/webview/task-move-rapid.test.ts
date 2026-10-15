import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot, BoardTask, WebviewIntentBody } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

/**
 * A REORDER PAINTS ON THE CLICK, AND A SECOND CLICK BEFORE THE FIRST IS ANSWERED STILL COUNTS.
 *
 * USER REPORT, 2026-10-01 (msg:69xhnxjr1gmkz0ny5xr9): "if I move the task up twice, before the
 * state is committed" both moves must land. The arrows used to go disabled for the round trip, so
 * the second press was dropped. Now each press is computed against the order the previous one
 * painted, and the host runs them in the order sent.
 *
 * The fake below IS the host: it records what was posted and answers when the test says so.
 */
const posted: (WebviewIntentBody & { id: string })[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: WebviewIntentBody & { id: string }) => posted.push(msg),
}));

const { acceptHostMessage } = await import('./bridge.ts');
const { applySnapshot, board, pendingOps, resetBoard, sendIntent } =
  await import('./board-store.ts');
const { controlKey, isBusy } = await import('./in-flight.ts');
const { optimisticFor } = await import('./optimistic.ts');
const { groupTasksForList, moveIntent } = await import('./task-order.ts');

const row = readFileSync(resolve(import.meta.dirname, './components/TaskRow.vue'), 'utf8');
const host = readFileSync(resolve(import.meta.dirname, '../extension/index.ts'), 'utf8');

const task = (id: string, rank: number): BoardTask => ({
  id,
  ask: id,
  state: 'open',
  stateRaw: 'open',
  rank,
});

/** The list as painted — what the arrows are computed against in `TasksTab.vue`. */
const painted = () => groupTasksForList(board.value.tasks).flatMap(g => g.tasks);
const order = () => painted().map(t => t.id);

/** One arrow press, made exactly as the tab makes it: against the painted order. */
const press = (id: string, step: -1 | 1) => {
  const intent = moveIntent(painted(), painted().find(t => t.id === id)!, step);
  const sent = sendIntent(intent!);
  sent.catch(() => undefined);
  return { id: posted[posted.length - 1].id, intent: intent!, sent };
};

let truth: BoardSnapshot;

/** The host writes the move, posts the new board, THEN acks — the order `handleIntent` keeps. */
const commit = async (click: ReturnType<typeof press>) => {
  truth = optimisticFor(click.intent)!(truth);
  applySnapshot(truth);
  acceptHostMessage({ type: 'intentSettled', id: click.id });
  await click.sent;
};
const refuse = async (click: ReturnType<typeof press>) => {
  acceptHostMessage({ type: 'intentFailed', id: click.id, message: 'refused' });
  await click.sent.catch(() => undefined);
};

beforeEach(() => {
  posted.length = 0;
  resetBoard();
  truth = { ...EMPTY_BOARD, connected: true, tasks: [task('a', 1), task('b', 2), task('c', 3)] };
  applySnapshot(truth);
});

describe('reordering a task from the board', () => {
  it('moves the row on the click, with the write still unanswered', () => {
    press('c', -1);
    expect(order()).toEqual(['a', 'c', 'b']);
    expect(pendingOps.value).toBe(1);
  });

  it('two presses up before any ack both apply, and still stand once both are acked', async () => {
    const first = press('c', -1);
    const second = press('c', -1);
    // The second anchor is the row the FIRST press put above it, not the one the host last said.
    expect(first.intent).toMatchObject({ before: 'b' });
    expect(second.intent).toMatchObject({ before: 'a' });
    expect(order()).toEqual(['c', 'a', 'b']);

    await commit(first);
    expect(order()).toEqual(['c', 'a', 'b']);
    await commit(second);
    expect(pendingOps.value).toBe(0);
    expect(order()).toEqual(['c', 'a', 'b']);
    expect(groupTasksForList(truth.tasks)[0].tasks.map(t => t.id)).toEqual(['c', 'a', 'b']);
  });

  it('a refused move snaps back to the host order', async () => {
    const click = press('c', -1);
    await refuse(click);
    expect(pendingOps.value).toBe(0);
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it('a refused move leaves the other pending move painted', async () => {
    const up = press('c', -1); // a c b
    const down = press('a', 1); // c a b — `a` lands after `c`
    expect(order()).toEqual(['c', 'a', 'b']);
    await refuse(up);
    // `c` is back where the host has it; `a` still sits after it, as the pending press asked.
    expect(order()).toEqual(['b', 'c', 'a']);
    await commit(down);
    expect(order()).toEqual(['b', 'c', 'a']);
  });

  it('keeps both arrows enabled while the row has a move in flight', () => {
    press('c', -1);
    expect(isBusy(controlKey('moveTask', 'c'))).toBe(true);
    // The busy key only paints the pulse; it is no longer part of either arrow's `disabled`.
    expect(row).toContain(':disabled="!props.canMoveUp"');
    expect(row).toContain(':disabled="!props.canMoveDown"');
    expect(row).not.toMatch(/:disabled="[^"]*\bmoveBusy\b/);
  });

  /**
   * USER REPORT, 2026-10-15 (msg:v03zziaoq96mvkpim40o): tasks 1-4, task 3 clicked all the way up
   * and task 2 all the way down — 3 moved, 2 did not. A real board ships the router's `serveIndex`
   * on every row and the list sorts by it before `rank`, so the host below answers the way the real
   * one does: it re-serves the tasks in their new order, numbered 0, 1, 2…
   */
  describe('on a board that carries the serve order', () => {
    const served = (id: string, serveIndex: number): BoardTask => ({ ...task(id, serveIndex + 1), serveIndex });
    const hostOrder = () => groupTasksForList(truth.tasks).flatMap(g => g.tasks.map(t => t.id));
    const hostCommit = async (click: ReturnType<typeof press>) => {
      const ids = hostOrder().filter(id => id !== click.intent.taskId);
      const { before, after } = click.intent as { before?: string; after?: string };
      ids.splice(before ? ids.indexOf(before) : ids.indexOf(after!) + 1, 0, click.intent.taskId);
      truth = {
        ...truth,
        tasks: ids.map((id, i) => ({ ...truth.tasks.find(t => t.id === id)!, rank: i + 1, serveIndex: i })),
      };
      applySnapshot(truth);
      acceptHostMessage({ type: 'intentSettled', id: click.id });
      await click.sent;
    };

    beforeEach(() => {
      truth = { ...EMPTY_BOARD, connected: true, tasks: ['1', '2', '3', '4'].map((id, i) => served(id, i)) };
      applySnapshot(truth);
    });

    it('a press moves the row on the click', () => {
      press('3', -1);
      expect(order()).toEqual(['1', '3', '2', '4']);
    });

    it('3 up to the top and 2 down to the bottom, press by press, all before any ack, all land', async () => {
      const clicks = [press('3', -1), press('3', -1), press('2', 1)];
      expect(order()).toEqual(['3', '1', '4', '2']);
      for (const c of clicks) await hostCommit(c);
      expect(hostOrder()).toEqual(['3', '1', '4', '2']);
      expect(order()).toEqual(['3', '1', '4', '2']);
    });

    it('interleaved presses of 3 up and 2 down all land', async () => {
      const clicks = [press('3', -1), press('2', 1), press('3', -1)];
      for (const c of clicks) await hostCommit(c);
      expect(hostOrder()).toEqual(['3', '1', '4', '2']);
    });

    it('3 to the top and 2 to the bottom, both before any ack, both land', async () => {
      const top = moveIntent(painted(), painted().find(t => t.id === '3')!, -1, true)!;
      const s1 = sendIntent(top);
      const first = { id: posted.at(-1)!.id, intent: top, sent: s1 };
      const bottom = moveIntent(painted(), painted().find(t => t.id === '2')!, 1, true)!;
      const s2 = sendIntent(bottom);
      const second = { id: posted.at(-1)!.id, intent: bottom, sent: s2 };
      expect(order()).toEqual(['3', '1', '4', '2']);
      await hostCommit(first);
      await hostCommit(second);
      expect(hostOrder()).toEqual(['3', '1', '4', '2']);
    });

    it('a refused press puts the row back where the host has it, the other press still painted', async () => {
      const up = press('3', -1); // 1 3 2 4
      const down = press('1', 1); // 3 1 2 4
      await refuse(up);
      // 3 is back where the host has it; 1 still sits after it, as the pending press asked.
      expect(order()).toEqual(['2', '3', '1', '4']);
      await refuse(down);
      expect(order()).toEqual(['1', '2', '3', '4']);
    });
  });

  it('the host runs moves one at a time, in the order they were sent', () => {
    expect(host).toContain('const run = moveQueue.then(() => placeTask(taskId, before, after));');
    expect(host).toContain('moveQueue = run.catch(() => undefined);');
  });
});
