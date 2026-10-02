// @vitest-environment happy-dom
import { cleanup, render, screen, within } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { acceptFinishedTasks, resetFinishedTasks } = await import('./finished-tasks');
const { default: AllTasksTab } = await import('./components/AllTasksTab.vue');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * ALL TASKS LISTS A TASK WITH THE TASKS TAB'S OWN ROW (msg:420aucoakr2dqievv4hs): the same card,
 * shut and open, rather than a row of its own. Read off what a reader can reach: the card's
 * header and every control it carries, named the same on both tabs.
 */
const ROOT = '/work/a';
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  root: ROOT,
  tasks: [
    {
      id: 'live1abcdef',
      ask: 'Fix the login bug',
      state: 'open',
      stateRaw: 'open',
      origin: 'user',
      acs: ['Login works'],
      tags: ['auth'],
      createdAt: '2026-09-20T00:00:00Z',
    },
  ],
};

/** The card holding the task's header, and the names of every button on it. */
const controls = () => {
  const card = screen.getByRole('button', { name: /^Expand task: Fix the login bug/ }).closest('article')!;
  return within(card as HTMLElement)
    .getAllByRole('button')
    .map(b => b.getAttribute('aria-label') ?? b.textContent?.trim());
};

afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetFinishedTasks();
});

describe('one task on both tabs', () => {
  it('is the same card, with the same controls', async () => {
    boardReady.value = true;
    render(TasksTab, { props: { snapshot, send: () => undefined } });
    const onTasks = controls();
    cleanup();

    render(AllTasksTab, { props: { snapshot, send: () => undefined } });
    acceptFinishedTasks({ type: 'finishedTasks', root: ROOT, archived: false, offset: 0, total: 0, tasks: [] });
    await nextTick();
    const onAll = controls();

    expect(onTasks.length).toBeGreaterThan(1);
    expect(onAll).toEqual(onTasks);
  });

  it('shows a done task that was never fetched as the same card, shut', async () => {
    boardReady.value = true;
    render(AllTasksTab, { props: { snapshot: { ...EMPTY_BOARD, root: ROOT }, send: () => undefined } });
    acceptFinishedTasks({
      type: 'finishedTasks',
      root: ROOT,
      archived: false,
      offset: 0,
      total: 1,
      tasks: [{ id: 'done1abcdef', ask: 'Tidy the docs', origin: 'claude', completedAt: '2026-09-25T00:00:00Z' }],
    });
    await nextTick();

    const card = screen.getByRole('button', { name: /^Expand task: Tidy the docs/ }).closest('article');
    expect(card).not.toBeNull();
    expect(within(card as HTMLElement).getByRole('button', { name: 'Reopen task: Tidy the docs' })).toBeTruthy();
  });
});
