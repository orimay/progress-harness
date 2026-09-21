import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { optimisticFor } from './optimistic';
import { groupTasksForList } from './task-order';
import { stateLabel, stateTitle } from './useBoard';

/**
 * THE BOARD CAN FINISH A TASK, PARK IT, AND BRING IT BACK.
 *
 * Before this, a row could be reordered, annotated and discarded and that was the whole of it —
 * `TaskRow.vue` sent two intents, and of the protocol's task-touching intents none moved a task's
 * state except into the archive. The design proto treats the two that were missing as the PRIMARY
 * per-row gesture: every row carries `Done` and `Postpone`, and its list teaches "swipe a task
 * right to finish, left to postpone". Reopen is the third because it is what makes the first two
 * safe to offer on a single press with no confirmation.
 *
 * The component is not mounted (this tree has no renderer under vitest — see `vitest.config.ts`),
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

  it('refuses a row a worker is holding, and says why instead of hiding the control', () => {
    expect(row).toContain(':disabled="finishBusy || !!liveBlocked"');
    expect(row).toContain(':disabled="parkBusy || !!liveBlocked"');
    expect(row).toContain('It is being worked right now. Stop its worker first.');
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

  it('parks onto `feedback` — live, but never served', () => {
    expect(host).toContain("case 'parkTask':");
    expect(host).toContain("JSON.stringify({ page: 'state', task: taskId, to: 'feedback' })");
  });

  it('reopens onto `open`', () => {
    expect(host).toContain("case 'reopenTask':");
    expect(host).toContain("JSON.stringify({ page: 'state', task: taskId, to: 'open' })");
  });

  it('repaints the board once each write has landed', () => {
    for (const fn of ['finishTask', 'parkTask', 'reopenTask'])
      expect(host).toContain(`${fn}(msg.taskId).then(queueSnapshotPush)`);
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

  it('keeps the two gates that would lose something, and lands through `completeTask`', () => {
    // An unanswered question is a decision waiting on the user; a standing subtask is work a
    // parent must not be called finished over. `completeTask` is what strips the finished id out
    // of every dependent's `blocked_by` — a bare `setTaskState` would leave them pointing at it.
    expect(stepPage).toContain(
      '`${sid} has ${openQuestions} unanswered question(s) — closing it would lose the decision they are waiting on.`',
    );
    expect(stepPage).toContain('`${sid} has ${unfinished.length} unfinished subtask(s): ` +');
    expect(stepPage).toContain(
      'await completeTask(db, task.id, { landDone: true });',
    );
  });
});

describe('the row moves into the matching group on the press', () => {
  it('finishing puts it under Done', () => {
    const before = boardOf(task({ id: 'a' }));
    expect(groupOf(before, 'a')).toBe('Open');
    const after = optimisticFor({ type: 'finishTask', taskId: 'a' })!(before);
    expect(groupOf(after, 'a')).toBe('Done');
  });

  it('parking puts it under Parked, beside the rows a question is holding', () => {
    const before = boardOf(task({ id: 'a' }), task({ id: 'b', state: 'blocked', stateRaw: 'questions' }));
    const after = optimisticFor({ type: 'parkTask', taskId: 'a' })!(before);
    expect(groupOf(after, 'a')).toBe('Parked');
    expect(groupOf(after, 'a')).toBe(groupOf(after, 'b'));
  });

  it('reopening a finished row puts it back under Open', () => {
    const before = boardOf(task({ id: 'a', state: 'done', stateRaw: 'done' }));
    expect(groupOf(before, 'a')).toBe('Done');
    const after = optimisticFor({ type: 'reopenTask', taskId: 'a' })!(before);
    expect(groupOf(after, 'a')).toBe('Open');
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

  it('says "parked" on the pill of a row the reader just parked', () => {
    // The tracker's word for that column is `feedback`, and painting it would have the row
    // disagreeing with both the button that moved it and the `Parked` heading it landed under.
    // The two kinds of parked are still told apart in the sentence the pill carries on hover.
    expect(stateLabel('feedback')).toBe('parked');
    expect(stateLabel('feedback')).toBe(stateLabel('questions'));
    expect(stateTitle('feedback')).not.toBe(stateTitle('questions'));
    expect(stateTitle('feedback')).toContain('until you reopen it');
  });

  it('touches only the row that was pressed', () => {
    const before = boardOf(task({ id: 'a' }), task({ id: 'b' }));
    const after = optimisticFor({ type: 'finishTask', taskId: 'a' })!(before);
    expect(after.tasks.find(t => t.id === 'b')).toEqual(before.tasks.find(t => t.id === 'b'));
  });
});
