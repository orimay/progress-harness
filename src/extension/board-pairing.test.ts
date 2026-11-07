import type { Surreal } from 'surrealdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { insertMessage } from '../tracker/db/messages.ts';
import { insertTask, setTaskState, updateTaskFields } from '../tracker/db/tasks.ts';
import {
  type BoardData,
  connectGuide,
  disposeGuide,
  getBoardData,
  setGuideRuntime,
  watchBoard,
} from './guide.ts';
import { slow } from '../test-scale.ts';

/**
 * THE BOARD IS A PAIRED LIVE SELECT + SELECT, IN THAT ORDER.
 *
 * The failure these cases exist for is the one the user reported on 2026-09-15: a worker was
 * running, the task row read `in_progress` when the store was queried directly, and the Progress
 * Harness interface did not show it. Two halves are needed to close it, and neither is enough:
 *
 *   - a SELECT alone can only describe the instant it ran, so anything written afterwards is
 *     invisible until somebody presses something;
 *   - a LIVE SELECT alone can never report a row written BEFORE it was attached, so everything
 *     that landed in the gap between the last read and the subscription falls through both.
 *
 * So the ORDER is the property: attach first, read second. A row written in the gap is then
 * covered by the read instead of falling through it. `watchBoard` holds NO timer at all any more,
 * which is what makes the assertions mean something — nothing below can pass on a periodic tick,
 * because there is no tick.
 *
 * Driven against a REAL store (`GUIDE_ENGINE=mem`, honoured by `TrackerRuntime.openDb`) through
 * the same `watchBoard` + `getBoardData` pair the extension host wires together in `index.ts`, so
 * a case cannot pass against a mock whose ordering differs from the runtime's.
 */

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

/** Poll a condition inside the test only — the code under test is never polled by this. */
async function until(cond: () => boolean, ms = slow(10_000)): Promise<boolean> {
  const deadline = Date.now() + slow(ms);
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return cond();
}

/**
 * The webview's one reactive variable, standing in for `board-store.ts`'s `server` ref: the host
 * builds ONE board read and every surface renders that. The recorder is deliberately the whole
 * `BoardData` and not a per-surface fetch — counts, tasks, questions and unprocessed messages all
 * come from the same value here for the same reason they do on the board.
 */
function reactiveBoard(): {
  onChange: () => void;
  state: () => BoardData | undefined;
} {
  return reactiveBoardOf(undefined);
}

/** The same recorder, reading one named folder rather than the active one. */
function reactiveBoardOf(folder: string | undefined): {
  onChange: () => void;
  state: () => BoardData | undefined;
} {
  let state: BoardData | undefined;
  return {
    onChange: (): void => {
      void getBoardData(folder).then(board => {
        state = board;
      });
    },
    state: () => state,
  };
}

let root: string;
let db: Surreal;
let previousEngine: string | undefined;
/** Roots a case pointed the bridge at mid-test; removed with `root` in the teardown. */
let swappedRoots: string[] = [];

beforeEach(async () => {
  previousEngine = process.env.GUIDE_ENGINE;
  process.env.GUIDE_ENGINE = 'mem';
  root = mkdtempSync(join(tmpdir(), 'harness-board-pairing-'));
  swappedRoots = [];
  setGuideRuntime(root);
  db = await connectGuide();
});

afterEach(() => {
  disposeGuide();
  if (previousEngine === undefined) delete process.env.GUIDE_ENGINE;
  else process.env.GUIDE_ENGINE = previousEngine;
  rmSync(root, { force: true, recursive: true });
  for (const dir of swappedRoots) rmSync(dir, { force: true, recursive: true });
});

describe('watchBoard pairs its live subscription with a read', () => {
  it('surfaces a row written in the gap, which no live event will ever announce', async () => {
    // WRITTEN IN THE GAP: this row lands before the subscription exists, so the LIVE SELECT can
    // never announce it — no notification for it is ever delivered, not late, not at all. The only
    // thing that can bring it to the board is the SELECT the attach owes it. Read-after-attach is
    // therefore the single hypothesis a pass here is consistent with.
    await insertTask(
      db,
      { summary: 'gap', title: 'written between the read and the attach' },
      NO_EMBED,
    );

    const board = reactiveBoard();
    const watch = watchBoard(board.onChange);
    try {
      const arrived = await until(() =>
        (board.state()?.tasks ?? []).some(t => t.ask === 'written between the read and the attach'),
      );
      expect(arrived).toBe(true);
    } finally {
      watch.dispose();
    }
  });

  it('shows a task the tracker moved to in_progress, with nothing pressed and no tick', async () => {
    // The 2026-09-15 report itself: the DB says `in_progress`, the interface does not. The move is
    // an UPDATE made after the board has already settled — the live half — and the assertion is
    // that the state the interface renders says `in_progress` without anybody asking it to.
    const task = await insertTask(
      db,
      { summary: 'running', title: 'a task a worker is holding' },
      NO_EMBED,
    );
    const board = reactiveBoard();
    const watch = watchBoard(board.onChange);
    try {
      expect(await until(() => (board.state()?.tasks.length ?? 0) > 0)).toBe(true);
      expect(board.state()?.tasks[0]?.state).toBe('open');

      await setTaskState(db, task.id, 'in_progress');

      expect(
        await until(() => (board.state()?.tasks ?? []).some(t => t.state === 'in_progress')),
      ).toBe(true);
    } finally {
      watch.dispose();
    }
  });

  it('feeds counts, tasks, questions and unprocessed messages from the SAME read', async () => {
    // One reactive value, not a fetch per surface: the tally, the list and the queue in a single
    // board state describe one instant, so a count can never disagree with the list under it.
    const task = await insertTask(
      db,
      { summary: 'parked', title: 'a task parked on a question' },
      NO_EMBED,
    );
    const board = reactiveBoard();
    const watch = watchBoard(board.onChange);
    try {
      expect(await until(() => (board.state()?.tasks.length ?? 0) > 0)).toBe(true);

      await insertMessage(db, 'an untriaged message');
      await updateTaskFields(
        db,
        task.id,
        { questions: [{ ask: 'which one?', id: 'qpair01', verify: 'decided' }] },
        NO_EMBED,
      );

      const agreed = await until(() => {
        const state = board.state();
        if (!state?.counts) return false;
        return (
          state.counts.unprocessed === 1 &&
          state.counts.questions === 1 &&
          state.questions.some(q => q.id === 'qpair01') &&
          state.tasks.some(t => t.state === 'blocked')
        );
      });
      expect(agreed).toBe(true);
    } finally {
      watch.dispose();
    }
  });

  it('keeps a folder live after the board makes another folder active', async () => {
    // SIDE BY SIDE. Pointing the bridge at a second folder used to dispose the first one's runtime,
    // killing every live query on it. Now each folder keeps its own runtime: the first folder's
    // watch still hears its writes while the second folder is active, and the second folder's own
    // watch hears the second folder's — neither repaints off the other's store.
    const first = reactiveBoardOf(root);
    const firstWatch = watchBoard(first.onChange, root);
    const other = mkdtempSync(join(tmpdir(), 'harness-board-side-'));
    swappedRoots.push(other);
    setGuideRuntime(other);
    const second = reactiveBoardOf(other);
    const secondWatch = watchBoard(second.onChange);
    try {
      const otherDb = await connectGuide();
      await insertTask(db, { summary: 'first', title: 'a task in the first root' }, NO_EMBED);
      await insertTask(otherDb, { summary: 'second', title: 'a task in the other root' }, NO_EMBED);

      expect(
        await until(() =>
          (first.state()?.tasks ?? []).some(t => t.ask === 'a task in the first root'),
        ),
      ).toBe(true);
      expect(
        await until(() =>
          (second.state()?.tasks ?? []).some(t => t.ask === 'a task in the other root'),
        ),
      ).toBe(true);
      expect((first.state()?.tasks ?? []).map(t => t.ask)).toEqual(['a task in the first root']);
      expect((second.state()?.tasks ?? []).map(t => t.ask)).toEqual(['a task in the other root']);
    } finally {
      firstWatch.dispose();
      secondWatch.dispose();
    }
  });
});
