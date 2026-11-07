import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { confirmedMove, optimisticFor } from './optimistic';
import { groupTasksForList } from './task-order';
import { stateLabel, stateTitle } from './useBoard';

/**
 * THE BOARD CAN FINISH A TASK, PARK IT, AND BRING IT BACK.
 *
 * Before this, a row could be reordered, annotated and discarded and that was the whole of it —
 * `TaskRow.vue` sent two intents, and of the protocol's task-touching intents none moved a task's
 * state except into the archive. The design proto treats the two that were missing as the PRIMARY
 * per-row gesture: every row carries `Done` and `Postpone`, and its list teaches "swipe a task
 * right to finish, left to postpone". Reopen is the third because it is the way the first two
 * came back from.
 *
 * THE HOST ASKS FIRST — USER RULING 2026-09-24: every task button confirms, because a mis-click
 * costs too much (a done nobody checked, a finished task handed to a worker again). The press
 * sends the intent, the host opens a modal, and only its confirm writes — and the webview paints
 * the move optimistically only when the host's `confirmed` frame arrives, never on the press, so
 * a dismissal changes nothing on screen.
 * The component is not mounted (this tree has no renderer under the test runner — see the test config),
 * so this is the same division the sibling suites use: the pure modules are DRIVEN, and the parts
 * that only exist in a template or in the host are read out of the source.
 */
const row = readFileSync(resolve(import.meta.dirname, './components/TaskRow.vue'), 'utf8');
const host = readFileSync(resolve(import.meta.dirname, '../extension/index.ts'), 'utf8');
const stepPage = readFileSync(resolve(import.meta.dirname, '../tracker/step.ts'), 'utf8');

const task = (over: Partial<BoardTask>): BoardTask => ({
  id: 't1',
  ask: 'anything',
  state: 'open',
  stateRaw: 'open',
  ...over,
});
const boardOf = (...tasks: BoardTask[]): BoardSnapshot => ({ ...EMPTY_BOARD, tasks });

/** The heading the row would be painted under, which is the whole visible effect of these three. */
const groupOf = (snapshot: BoardSnapshot, id: string): string | undefined =>
  groupTasksForList(snapshot.tasks).find(g => g.tasks.some(t => t.id === id))?.label;

describe('the three controls on a task row', () => {
  it('sends the task id and nothing else', () => {
    expect(row).toContain("props.send({ type: 'finishTask', taskId: props.task.id })");
    expect(row).toContain("props.send({ type: 'parkTask', taskId: props.task.id })");
    expect(row).toContain("props.send({ type: 'reopenTask', taskId: props.task.id })");
  });

  it('swaps the pair for the way back, rather than painting a dead third button', () => {
    // A live row is offered Finish and Park; a closed or parked one is offered Reopen. Both sets
    // hang off one condition, so neither can drift into showing both.
    expect(row).toContain('v-if="canReopen"');
    expect(row).toContain(':aria-label="`Mark this task finished: ${titleText}`"');
    expect(row).toContain(':aria-label="`Park this task for later: ${titleText}`"');
    expect(row).toContain(':aria-label="`Reopen task: ${titleText}`"');
  });

  it('parks a row a worker is holding — only the validate lane holds Postpone back', () => {
    expect(row).toContain(':disabled="parkBusy || !!validatingBlocked"');
    expect(row).toContain('Set this task aside while its worker is still on it');
    expect(row).not.toContain('Stop it first');
  });

  it('finishes a row a worker is holding — only the validate lane holds Finish back', () => {
    expect(row).toContain(':disabled="finishBusy || !!validatingBlocked"');
    expect(row).toContain('Mark this task finished while its worker is still on it');
  });

  it('refuses to reopen a question-held row, because the tracker would revert that write', () => {
    // `task_questions_state` derives that state from the unanswered count, so `to: open` is undone
    // within the same write. The control has to say so rather than look like it did nothing.
    expect(row).toContain(':disabled="reopenBusy || !!reopenBlocked"');
    expect(row).toContain('It is held by a question, not by its state');
  });

  it('says it is working while the host has not answered', () => {
    for (const busy of ['finishBusy', 'parkBusy', 'reopenBusy'])
      expect(row).toContain(`:aria-busy="${busy}"`);
  });
});

describe('the host turns each press into one `state` page call', () => {
  it('finishes with the user flag the page opens its done-escape on', () => {
    expect(host).toContain("case 'finishTask':");
    expect(host).toContain(
      "JSON.stringify({ page: 'state', task: taskId, to: 'done', fromUser: true })",
    );
  });

  it('posts the `confirmed` frame AFTER the modal, BEFORE the write it greenlights', () => {
    // The paint must ride on the user's yes, and the yes arrives as a frame between the confirm
    // and the `step` — so the webview moves the row while the write streams in, and the repaint
    // and the ack land on top of that in order. The confirm label itself is what the gate wants.
    for (const move of ['finishTask', 'parkTask', 'reopenTask'])
      expect(host).toContain(
        "{ type: 'confirmed', id: intentId }",
      );
    const confirm = host.indexOf('{ type: \'confirmed\', id: intentId }');
    const write = host.indexOf("page: 'state', task: taskId, to: 'done', fromUser: true");
    expect(confirm).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(confirm);
  });

  it('parks onto `feedback` — live, but never served', () => {
    expect(host).toContain("case 'parkTask':");
    expect(host).toContain("JSON.stringify({ page: 'state', task: taskId, to: 'feedback' })");
  });

  it('reopens onto `open`', () => {
    expect(host).toContain("case 'reopenTask':");
    expect(host).toContain("JSON.stringify({ page: 'state', task: taskId, to: 'open' })");
  });

  it('repaints the board once each write has landed', () => {
    // The intent id and sender travel in too: the handler posts the sender's `confirmed` frame
    // between the modal and the write, which needs both of them.
    for (const fn of ['finishTask', 'parkTask', 'reopenTask'])
      expect(host).toContain(`${fn}(msg.taskId, msg.id, sender).then(queueSnapshotPush)`);
  });
});

describe('a running task can be stopped from its own row', () => {
  it('offers Stop on the row a worker holds, and only there', () => {
    expect(row).toContain("v-if=\"rawState === 'in_progress'\"");
    expect(row).toContain("props.send({ type: 'stopTask', taskId: props.task.id })");
    expect(row).toContain(':aria-label="`Stop working this task: ${titleText}`"');
    expect(row).toContain(':disabled="stopBusy"');
  });

  it('parks it, so the claim drops and the lane stops that worker and moves on', () => {
    expect(host).toContain("case 'stopTask':");
    expect(host).toContain('stopTask(msg.taskId, msg.id, sender).then(queueSnapshotPush)');
    const fn = host.slice(host.indexOf('async function stopTask'));
    expect(fn).toContain("JSON.stringify({ page: 'state', task: taskId, to: 'feedback' })");
  });

  it('paints under Parked only once the user confirmed', () => {
    const stop = { type: 'stopTask', taskId: 't1' } as const;
    expect(confirmedMove(stop)).toBe(true);
    const op = optimisticFor(stop);
    const next = op?.(boardOf(task({ state: 'in_progress', stateRaw: 'in_progress' })));
    expect(next?.tasks[0]?.stateRaw).toBe('feedback');
  });
});

describe('the completion gate is not opened for anyone else', () => {
  it('still refuses a bare `to: done` and points at the check-running page', () => {
    expect(stepPage).toContain('if (state.fromUser === true) return runUserFinish(db, task, sid);');
    expect(stepPage).toContain(
      '`${sid} cannot be marked done from here — this page writes a state word and verifies nothing.`',
    );
  });

  it('records a user completion as unverified, where every receipt reads it back', () => {
    // `lastVerificationStamp` reads dx_notes, so this sentence is what `complete`'s already-done
    // refusal and the fulfillment board print for such a task — it must not look like a check.
    expect(stepPage).toContain(
      "'Verified: NOT VERIFIED HERE — the USER marked this finished from the dashboard. '",
    );
    expect(stepPage).toContain(
      "await appendWorkLog(db, task.id, `[user] marked done from the dashboard — ${stamp}`);",
    );
  });

  it('keeps the gate that would lose something, and lands through `completeTask`', () => {
    // An unanswered question, on the task or a subtask, is a decision waiting on the user; standing
    // subtasks are finished with the parent (user-finish.test.ts). `completeTask` is what strips the
    // finished id out of every dependent's `blocked_by` — a bare `setTaskState` would leave them
    // pointing at it.
    expect(stepPage).toContain(
      '`${sid} has ${openQuestions} unanswered question(s) — closing it would lose the decision they are waiting on.`',
    );
    expect(stepPage).toContain('`${sid} has ${asking.length} subtask(s) with unanswered questions: ` +');
    expect(stepPage).toContain(
      'await completeTask(db, task.id, { landDone: true });',
    );
  });
});

describe('the row moves into the matching group once the user has said yes', () => {
  it('finishing puts it under Done', () => {
    const before = boardOf(task({ id: 'a' }));
    expect(groupOf(before, 'a')).toBe('Open');
    const painted = optimisticFor({ type: 'finishTask', taskId: 'a' })!(before);
    expect(groupOf(painted, 'a')).toBe('Done');
  });

  it('parking puts it under Parked, beside the rows a question is holding', () => {
    const before = boardOf(
      task({ id: 'a' }),
      task({ id: 'b', state: 'blocked', stateRaw: 'questions' }),
    );
    const painted = optimisticFor({ type: 'parkTask', taskId: 'a' })!(before);
    expect(groupOf(painted, 'a')).toBe('Parked');
    expect(groupOf(painted, 'a')).toBe(groupOf(painted, 'b'));
  });

  it('reopening a finished row puts it back under Open', () => {
    const before = boardOf(task({ id: 'a', state: 'done', stateRaw: 'done' }));
    expect(groupOf(before, 'a')).toBe('Done');
    const painted = optimisticFor({ type: 'reopenTask', taskId: 'a' })!(before);
    expect(groupOf(painted, 'a')).toBe('Open');
  });

  it('moves the derived word too, so no reopened row keeps a `blocked` pill', () => {
    // `state` is the board's compact domain (`boardState` in the host folds `feedback` onto
    // `blocked`); `stateRaw` is the tracker's own word. Painting one and not the other leaves the
    // pill and the heading disagreeing about the same row.
    const parked = optimisticFor({ type: 'parkTask', taskId: 'a' })!(boardOf(task({ id: 'a' })));
    expect(parked.tasks[0]).toMatchObject({ state: 'blocked', stateRaw: 'feedback' });
    const back = optimisticFor({ type: 'reopenTask', taskId: 'a' })!(parked);
    expect(back.tasks[0]).toMatchObject({ state: 'open', stateRaw: 'open' });
  });

  it('uses the same confirm set as the host modals — the excluded ones can never paint early', () => {
    for (const intent of [
      { type: 'finishTask', taskId: 'a' },
      { type: 'parkTask', taskId: 'a' },
      { type: 'reopenTask', taskId: 'a' },
    ]) {
      expect(optimisticFor({ ...intent } as never)).toBeDefined();
      expect(confirmedMove({ ...intent } as never)).toBe(true);
    }
    // Discard asks too, but has no optimistically predictable paint: exclusion from BOTH is what
    // keeps a dismissal from ever flashing a row onto or off the board.
    expect(confirmedMove({ type: 'discardTask', taskId: 'a' } as never)).toBe(false);
  });

  it('says "parked" on the pill of a row the reader just parked', () => {
    // The tracker's word for that column is `feedback`, and painting it would have the row
    // disagreeing with both the button that moved it and the `Parked` heading it landed under.
    // A question-held row says why it is parked; the one the reader parked says only that.
    expect(stateLabel('feedback')).toBe('parked');
    expect(stateLabel('questions')).toBe('parked · needs your answer');
    expect(stateTitle('feedback')).not.toBe(stateTitle('questions'));
    expect(stateTitle('feedback')).toContain('until you reopen it');
  });

  it('leaves an untouched row alone under the same fold', () => {
    const before = boardOf(task({ id: 'a' }), task({ id: 'b' }));
    const painted = optimisticFor({ type: 'finishTask', taskId: 'a' })!(before);
    expect(painted.tasks.find(t => t.id === 'b')).toEqual(before.tasks.find(t => t.id === 'b'));
  });
});
