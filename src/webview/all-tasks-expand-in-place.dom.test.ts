// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: { type: string; taskId?: string }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (msg: { type: string }) => posted.push(msg) }));

const { boardReady } = await import('./boot');
const { acceptFinishedTasks, resetFinishedTasks } = await import('./finished-tasks');
const { acceptLinkedTask, resetLinkedTasks } = await import('./linked-task');
const { activeTab } = await import('./nav');
const { default: AllTasksTab } = await import('./components/AllTasksTab.vue');

/**
 * A TASK PRESSED IN THE ALL TASKS LIST OPENS WHERE IT STANDS (msg:g07zhkprjgdlzduwjwgu): expanded,
 * at the index it already had, with the list neither reordered nor left for the Tasks tab.
 */
const ROOT = '/work/a';
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  root: ROOT,
  tasks: [
    { id: 'live1', ask: 'Fix the login bug', state: 'open', origin: 'user', createdAt: '2026-09-20T00:00:00Z' },
    { id: 'live2', ask: 'Write the login test', state: 'open', origin: 'user', createdAt: '2026-09-10T00:00:00Z' },
  ],
};
const doneTask: BoardTask = { id: 'new', ask: 'Tidy the docs', state: 'done', origin: 'claude' };

const items = () => within(screen.getByRole('list', { name: 'All tasks' })).getAllByRole('listitem');
const ids = () => items().map(li => li.getAttribute('data-task-id'));
/** The open card's own header — a section inside it folds with `aria-expanded` too. */
const cardHeader = (i: number) => within(items()[i]).queryByRole('button', { name: /^Collapse task:/, expanded: true });
const expandedAt = (i: number) => cardHeader(i) !== null;

beforeEach(async () => {
  boardReady.value = true;
  activeTab.value = 'all';
  render(AllTasksTab, { props: { snapshot, send: () => undefined } });
  acceptFinishedTasks({
    type: 'finishedTasks',
    root: ROOT,
    archived: false,
    offset: 0,
    total: 2,
    tasks: [
      { id: 'old', ask: 'Rename a helper', origin: 'claude', completedAt: '2026-08-01T00:00:00Z' },
      { id: 'new', ask: 'Tidy the docs', origin: 'claude', completedAt: '2026-09-25T00:00:00Z' },
    ],
  });
  await nextTick();
});
afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetFinishedTasks();
  resetLinkedTasks();
});

describe('pressing a task in All tasks', () => {
  it('expands a live task that is not first at its own index, on this tab', async () => {
    expect(ids()).toEqual(['live1', 'live2', 'new', 'old']);
    await fireEvent.click(within(items()[1]).getByRole('button', { name: /^Expand task: Write the login test/ }));

    expect(ids()).toEqual(['live1', 'live2', 'new', 'old']);
    expect(expandedAt(1)).toBe(true);
    expect([0, 2, 3].map(expandedAt)).toEqual([false, false, false]);
    expect(activeTab.value).toBe('all');
  });

  it('fetches a done task and expands it at its own index', async () => {
    await fireEvent.click(within(items()[2]).getByRole('button', { name: /^Expand task: Tidy the docs/ }));
    expect(posted.at(-1)).toMatchObject({ type: 'loadTask', taskId: 'new' });
    expect(within(items()[2]).getByText('Loading this task…')).toBeTruthy();

    acceptLinkedTask({ type: 'task', task: doneTask });
    await nextTick();

    expect(ids()).toEqual(['live1', 'live2', 'new', 'old']);
    expect(expandedAt(2)).toBe(true);
    expect(activeTab.value).toBe('all');
  });

  it('collapses back to the shut row in place', async () => {
    await fireEvent.click(within(items()[1]).getByRole('button', { name: /^Expand task: Write the login test/ }));
    await fireEvent.click(cardHeader(1)!);

    expect(ids()).toEqual(['live1', 'live2', 'new', 'old']);
    expect(expandedAt(1)).toBe(false);
  });
});
