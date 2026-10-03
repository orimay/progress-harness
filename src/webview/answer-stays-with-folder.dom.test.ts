// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot, HostMessage } from '../shared/protocol.ts';

const posted: { type: string; id: string; taskId?: string; root?: string }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string; id: string }) => posted.push(msg),
}));

const { EMPTY_BOARD } = await import('../shared/empty-board.ts');
const { resetBoard } = await import('./board-store');
const { activeTab } = await import('./nav');
const { default: App } = await import('./App.vue');

/**
 * USER REPORT, 2026-10-03: "Something went wrong — task "17qjb2txsj0j8g9rt1c1" not found in the
 * tracker at <other folder>". The question was answered on one folder's board; the board switched
 * to another folder before the host ran the answer, and the host sent it to the folder showing
 * then. The answer carries the folder it was typed in, and a task the tracker no
 * longer holds is no reason for the banner that says the tracker is unhealthy.
 */
const TASK = '17qjb2txsj0j8g9rt1c1';
const HOME = '/p/folder-a';
const OTHER = '/p/folder-b';

const boardOf = (root: string, withQuestion: boolean): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  root,
  questions: withQuestion ? [{ id: 'q5nm125', taskId: TASK, ask: 'Reload the window?' }] : [],
});

let version = 0;
const host = async (msg: HostMessage) => {
  window.dispatchEvent(new MessageEvent('message', { data: msg }));
  await vi.advanceTimersByTimeAsync(0);
};
const showBoard = (snapshot: BoardSnapshot) => host({ type: 'snapshot', payload: snapshot, version: ++version });
const answered = () => posted.filter(m => m.type === 'parkAnswer');
const answer = async (text: string) => {
  await fireEvent.update(screen.getByRole('textbox', { name: 'Your answer to this question' }), text);
  await fireEvent.click(screen.getByRole('button', { name: /^Answer — record/ }));
};

beforeEach(async () => {
  vi.useFakeTimers();
  resetBoard();
  render(App);
  await showBoard(boardOf(HOME, true));
  for (const { id } of posted.splice(0)) await host({ type: 'intentSettled', id });
  activeTab.value = 'questions';
  await vi.advanceTimersByTimeAsync(0);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  activeTab.value = 'board';
  posted.length = 0;
});

describe('an answer sent just before a folder switch', () => {
  it('names the folder it was typed in, not the one the board shows when the host runs it', async () => {
    await answer('reloaded');
    await showBoard(boardOf(OTHER, false));

    expect(answered().map(m => [m.taskId, m.root])).toEqual([[TASK, HOME]]);
  });

  it('raises no banner when the tracker no longer holds the task', async () => {
    await answer('reloaded');
    const [sent] = answered();
    await host({
      type: 'intentFailed',
      id: sent!.id,
      message: `no task ${TASK} in this tracker`,
      taskGone: true,
    });

    expect(screen.queryByText('Something went wrong')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Retry/ })).toBeNull();
  });

  it('still raises the banner for any other refusal', async () => {
    await answer('reloaded');
    const [sent] = answered();
    await host({ type: 'intentFailed', id: sent!.id, message: 'this question is already answered' });

    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.getByText('this question is already answered')).toBeTruthy();
  });
});
