import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BoardQuestion,
  BoardSnapshot,
  BoardTask,
  WebviewIntentBody,
} from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

/**
 * The store pulls in `bridge.ts`, which talks to the webview host at module load. The fake below
 * IS the host for this file: it records what was posted and lets each test answer in its own time,
 * which is the only way to observe the window between a click and its ack.
 */
const posted: (WebviewIntentBody & { id: string })[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: WebviewIntentBody & { id: string }) => posted.push(msg),
}));

const { acceptHostMessage, onIntentFailure } = await import('./bridge.ts');
const { applyFrame, applySnapshot, board, pendingOps, resetBoard, sendIntent } =
  await import('./board-store.ts');

const server = (paused: boolean): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  lane: { ...EMPTY_BOARD.lane, paused },
});

const lastId = () => posted[posted.length - 1].id;

beforeEach(() => {
  posted.length = 0;
  resetBoard();
});

describe('the painted board', () => {
  it('is the server snapshot until something is sent', () => {
    applySnapshot(server(true));
    expect(board.value.connected).toBe(true);
    expect(pendingOps.value).toBe(0);
  });

  it('shows the change at once, and keeps showing it until the host answers', async () => {
    applySnapshot(server(true));
    const done = sendIntent({ type: 'setPaused', paused: false });
    expect(board.value.lane.paused).toBe(false);
    expect(pendingOps.value).toBe(1);

    // The host repaints BEFORE it acks (`handleIntent`), and `postMessage` keeps that order — so a
    // snapshot that still says `paused` while the op is live must not undo the user's click.
    applySnapshot(server(true));
    expect(board.value.lane.paused).toBe(false);

    applySnapshot(server(false));
    acceptHostMessage({ type: 'intentSettled', id: lastId() });
    await done;
    expect(pendingOps.value).toBe(0);
    expect(board.value.lane.paused).toBe(false);
  });

  it('rolls back to the server state when the host refuses, and says why', async () => {
    const failures: string[] = [];
    onIntentFailure(m => failures.push(m));
    applySnapshot(server(true));

    const done = sendIntent({ type: 'setPaused', paused: false });
    expect(board.value.lane.paused).toBe(false);

    acceptHostMessage({
      type: 'intentFailed',
      id: lastId(),
      message: 'the lane could not be started',
    });
    await expect(done).rejects.toThrow('the lane could not be started');
    // Exactly the prior state, and nothing of the op left behind.
    expect(board.value).toEqual(server(true));
    expect(pendingOps.value).toBe(0);

    const { send } = await import('./board-store.ts');
    send({ type: 'setPaused', paused: false });
    acceptHostMessage({ type: 'intentFailed', id: lastId(), message: 'refused again' });
    await Promise.resolve();
    await Promise.resolve();
    expect(failures).toContain('refused again');
  });

  it('folds several in-flight changes in the order they were made', async () => {
    applySnapshot(server(true));
    const first = sendIntent({ type: 'setPaused', paused: false });
    const second = sendIntent({ type: 'setPaused', paused: true });
    expect(pendingOps.value).toBe(2);
    expect(board.value.lane.paused).toBe(true);

    // The FIRST one settling must not take the second one's change off the screen with it.
    acceptHostMessage({ type: 'intentSettled', id: posted[0].id });
    await first;
    expect(board.value.lane.paused).toBe(true);
    acceptHostMessage({ type: 'intentSettled', id: posted[1].id });
    await second;
  });

  it('sends an intent with no optimistic version untouched', async () => {
    // A stop is a request a worker may not honour — nothing to paint ahead of the host.
    const done = sendIntent({ type: 'stopWorkers' });
    expect(pendingOps.value).toBe(0);
    expect(posted[0].type).toBe('stopWorkers');
    acceptHostMessage({ type: 'intentSettled', id: lastId() });
    await done;
  });

  it('answers a question off the queue at once — and rolls the card back if refused', async () => {
    const q: BoardQuestion = { id: 'q111111', taskId: 'a', ask: 'which colour?' };
    const withQuestions = (questions: BoardQuestion[]): BoardSnapshot => ({
      ...server(true),
      questions,
    });
    applySnapshot(withQuestions([q]));

    // Answering is the intent's own confirmation, so the card leaves on the press — no `confirmed`
    // frame waits between the click and the paint.
    const done = sendIntent({ type: 'parkAnswer', taskId: 'a', questionId: q.id, answer: 'blue' });
    expect(board.value.questions).toEqual([]);
    expect(pendingOps.value).toBe(1);

    acceptHostMessage({ type: 'intentFailed', id: lastId(), message: 'already answered' });
    await expect(done).rejects.toThrow('already answered');
    expect(pendingOps.value).toBe(0);
    expect(board.value.questions).toEqual([q]);
  });

  it('lets the real snapshot settle an answer in flight without a snap-back', async () => {
    const q: BoardQuestion = { id: 'q111111', taskId: 'a', ask: 'which colour?' };
    const withQuestions = (questions: BoardQuestion[]): BoardSnapshot => ({
      ...server(true),
      questions,
    });
    applySnapshot(withQuestions([q]));

    const done = sendIntent({ type: 'parkAnswer', taskId: 'a', questionId: q.id, answer: 'blue' });
    expect(board.value.questions).toEqual([]);

    // The host repaints BEFORE the ack; a stale board without the question must not bring the card
    // back while the op is still live.
    applySnapshot(withQuestions([]));
    expect(board.value.questions).toEqual([]);
    acceptHostMessage({ type: 'intentSettled', id: lastId() });
    await done;
    expect(pendingOps.value).toBe(0);
    expect(board.value.questions).toEqual([]);
  });

  it('paints a confirmed task move only after `confirmed`, never on the press', async () => {
    // USER RULING 2026-09-24: finish/park/reopen ask first, so the row must not move when the
    // button is pressed — only when the host posts that the user picked the modal's label.
    const a: BoardTask = { id: 'a', ask: 'do it', state: 'open', stateRaw: 'open' };
    const boardOf = (tasks: BoardTask[]): BoardSnapshot => ({ ...server(true), tasks });
    applySnapshot(boardOf([a]));

    const done = sendIntent({ type: 'parkTask', taskId: 'a' });
    expect(pendingOps.value).toBe(0);
    expect(board.value.tasks[0].state).toBe('open');

    acceptHostMessage({ type: 'confirmed', id: lastId() });
    expect(pendingOps.value).toBe(1);
    expect(board.value.tasks[0]).toMatchObject({ state: 'blocked', stateRaw: 'feedback' });

    applySnapshot(boardOf([{ ...a, state: 'blocked', stateRaw: 'feedback' }]));
    acceptHostMessage({ type: 'intentSettled', id: lastId() });
    await done;
    expect(pendingOps.value).toBe(0);
    expect(board.value.tasks[0].state).toBe('blocked');
  });

  it('rolls a confirmed move back to the server state when the write is refused', async () => {
    const a: BoardTask = { id: 'a', ask: 'do it', state: 'open', stateRaw: 'open' };
    const boardOf = (tasks: BoardTask[]): BoardSnapshot => ({ ...server(true), tasks });
    applySnapshot(boardOf([a]));

    const done = sendIntent({ type: 'finishTask', taskId: 'a' });
    acceptHostMessage({ type: 'confirmed', id: lastId() });
    expect(board.value.tasks[0]).toMatchObject({ state: 'done', stateRaw: 'done' });

    acceptHostMessage({ type: 'intentFailed', id: lastId(), message: 'has a standing subtask' });
    await expect(done).rejects.toThrow('has a standing subtask');
    expect(pendingOps.value).toBe(0);
    // The server never changed, and nothing of the op is left folded over it.
    expect(board.value).toEqual(boardOf([a]));
  });
});

describe('frames from the host', () => {
  const task = (id: string, ask: string): BoardTask => ({ id, ask, state: 'open' });
  const full = (tasks: BoardTask[], version: number) =>
    applyFrame({ type: 'snapshot', payload: { ...server(true), tasks }, version });

  it('folds a patch onto the frame before it', () => {
    full([task('a', 'one')], 1);
    const applied = applyFrame({
      type: 'patch',
      version: 2,
      delta: { tasks: { order: ['a', 'b'], upsert: [task('b', 'two')] } },
    });
    expect(applied).toBe(true);
    expect(board.value.tasks.map(t => t.id)).toEqual(['a', 'b']);
  });

  it('asks for a whole board when a frame was missed, and keeps painting the old one', () => {
    full([task('a', 'one')], 1);
    const applied = applyFrame({
      type: 'patch',
      version: 5,
      delta: { tasks: { order: ['zzz'], upsert: [task('zzz', 'from a frame we never saw')] } },
    });
    expect(applied).toBe(false);
    expect(board.value.tasks.map(t => t.id)).toEqual(['a']);
    expect(posted[posted.length - 1].type).toBe('resubscribe');
  });

  it('asks ONCE, not once per frame after the gap', () => {
    full([task('a', 'one')], 1);
    const gap = { type: 'patch' as const, version: 9, delta: { fields: { connected: false } } };
    applyFrame(gap);
    applyFrame(gap);
    expect(posted.filter(p => p.type === 'resubscribe')).toHaveLength(1);
    // The whole board that answers it puts the stream back on its feet.
    full([task('a', 'one')], 10);
    expect(
      applyFrame({ type: 'patch', version: 11, delta: { fields: { connected: false } } }),
    ).toBe(true);
  });

  it('never folds a patch before any whole board has arrived', () => {
    expect(applyFrame({ type: 'patch', version: 1, delta: { fields: { connected: true } } })).toBe(
      false,
    );
    expect(board.value.connected).toBe(false);
  });
});
