import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { actionableTaskCount, NAV_TABS, tabBadge } from './useBoard.ts';

/**
 * THE SIZE OF WHAT IS BEHIND A LABEL, BEFORE THE READER CLICKS IT.
 *
 * Tasks was the only content tab with no number on it — the nav read `Board, Flow, Tasks,
 * Questions 2, Profiles 1`, so the one tab that holds the actual work was the one whose size you
 * had to open it to learn. The per-group counts were already painted INSIDE the tab (`Open 2`,
 * `Parked 1`, `Done 1`); the number simply never travelled out to the button.
 *
 * What the badge must NOT become is the total row count. A tab that says `Tasks 46` over a tracker
 * where 44 rows are archived has told the reader nothing they can act on — and counting on
 * `BoardTask.state` produces exactly that mistake in a quieter form, because a question-held task
 * travels as `state: 'open'` with `stateRaw: 'questions'`. That is the case pinned below.
 */

const task = (over: Partial<BoardTask> & { id: string }): BoardTask => ({
  ask: `task ${over.id}`,
  state: 'open',
  ...over,
});

const boardOf = (...tasks: BoardTask[]): BoardSnapshot => ({ ...EMPTY_BOARD, tasks });

describe('the number beside "Tasks"', () => {
  it('counts the rows a reader would pick up — ready, plus being worked on', () => {
    const badge = tabBadge(
      'tasks',
      boardOf(
        task({ id: 'a' }),
        task({ id: 'b', stateRaw: 'open' }),
        task({ id: 'c', state: 'in_progress', stateRaw: 'in_progress' }),
      ),
    );
    expect(badge).toEqual({ show: true, count: 3, tone: 'count' });
  });

  it('leaves out the work nobody has to look at', () => {
    expect(
      actionableTaskCount([
        task({ id: 'done', state: 'done', stateRaw: 'done' }),
        task({ id: 'archived', state: 'done', stateRaw: 'archived' }),
        task({ id: 'checking', state: 'validating', stateRaw: 'validating' }),
        task({ id: 'blocked', state: 'blocked' }),
      ]),
    ).toBe(0);
  });

  it('does not count a parked task, whose `state` still reads "open"', () => {
    // Both of these are painted under `Parked`, and both already have their own badge on
    // Questions. Keying the count on `state` instead of `stateRaw` would say them twice.
    const parked = [
      task({ id: 'q', state: 'open', stateRaw: 'questions' }),
      task({ id: 'fb', state: 'open', stateRaw: 'feedback' }),
    ];
    expect(parked.every(t => t.state === 'open')).toBe(true);
    expect(actionableTaskCount(parked)).toBe(0);
  });

  it('is hidden rather than painted as a zero when there is nothing to do', () => {
    expect(tabBadge('tasks', boardOf(task({ id: 'done', state: 'done', stateRaw: 'done' })))).toEqual(
      { show: false, count: 0, tone: 'count' },
    );
    expect(tabBadge('tasks', EMPTY_BOARD)).toEqual({ show: false, count: 0, tone: 'count' });
  });

  it('carries the sentence the tab strip prints on hover and reads out', () => {
    // `App.vue` takes the badge's `title` and its aria-label from the NAV_TABS entry, so a badge
    // without one announces "Tasks — 3:" and stops.
    expect(NAV_TABS.find(t => t.name === 'tasks')?.badgeTitle).toBeTruthy();
  });
});

describe('the other tabs are untouched by it', () => {
  it('still counts open questions and configured profiles', () => {
    const snapshot: BoardSnapshot = {
      ...EMPTY_BOARD,
      tasks: [task({ id: 'a' })],
      questions: [{ id: 'q1', ask: 'which one?', taskId: 'a' }],
    };
    expect(tabBadge('questions', snapshot)).toEqual({ show: true, count: 1, tone: 'prompt' });
    expect(tabBadge('board', snapshot)).toEqual({ show: false, count: 0, tone: 'count' });
    expect(tabBadge('flow', snapshot)).toEqual({ show: false, count: 0, tone: 'count' });
  });
});
