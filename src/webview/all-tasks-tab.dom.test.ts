// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardFinishedTask, BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: { type: string }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (msg: { type: string }) => posted.push(msg) }));

const { boardReady } = await import('./boot');
const { acceptFinishedTasks, finishedTasksStatus, resetFinishedTasks } = await import('./finished-tasks');
const { default: AllTasksTab } = await import('./components/AllTasksTab.vue');

/**
 * THE ALL TASKS TAB, mounted: every non-archived task (live from `tasks`, done from
 * `finishedTasks` — the host never sends an archived row in either), unfinished first, then by
 * completion date newest first, narrowed by text, by who started it, and by whether it has subtasks.
 */
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  tasks: [
    { id: 'live1', ask: 'Fix the login bug', state: 'open', origin: 'user', createdAt: '2026-09-20T00:00:00Z' },
    {
      id: 'live2',
      ask: 'Write the login test',
      state: 'in_progress',
      stateRaw: 'in_progress',
      origin: 'user',
      parent: { id: 'live1', summary: 'Fix the login bug' },
      createdAt: '2026-09-10T00:00:00Z',
    },
  ],
};
const finished: BoardFinishedTask[] = [
  { id: 'old', ask: 'Rename a helper', origin: 'claude', completedAt: '2026-08-01T00:00:00Z' },
  { id: 'new', ask: 'Tidy the docs', origin: 'claude', completedAt: '2026-09-25T00:00:00Z', parent: 'old' },
];

const rows = () =>
  within(screen.getByRole('list', { name: 'All tasks' }))
    .getAllByRole('listitem')
    .map(li => li.getAttribute('data-task-id'));

const press = (group: string, chip: string) =>
  fireEvent.click(within(screen.getByRole('group', { name: group })).getByRole('button', { name: chip }));

beforeEach(async () => {
  boardReady.value = true;
  render(AllTasksTab, { props: { snapshot, send: () => undefined } });
  // The tab asked for the done tasks on mount; this is the host's answer.
  expect(posted.at(-1)?.type).toBe('loadFinishedTasks');
  expect(finishedTasksStatus.value).toBe('loading');
  acceptFinishedTasks({ type: 'finishedTasks', archived: false, tasks: finished });
  await nextTick();
});
afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetFinishedTasks();
});

describe('the All tasks tab', () => {
  it('lists unfinished tasks first, then done ones by completion date, newest first', () => {
    expect(rows()).toEqual(['live1', 'live2', 'new', 'old']);
  });

  it('narrows by text', async () => {
    await fireEvent.update(screen.getByRole('searchbox'), 'login');
    expect(rows()).toEqual(['live1', 'live2']);
  });

  it('narrows by who started the task', async () => {
    await press('Started by', 'Claude');
    expect(rows()).toEqual(['new', 'old']);
    await press('Started by', 'You');
    expect(rows()).toEqual(['live1', 'live2']);
  });

  it('narrows by whether the task has subtasks', async () => {
    await press('Subtasks', 'Has subtasks');
    expect(rows()).toEqual(['live1', 'old']);
    await press('Subtasks', 'No subtasks');
    expect(rows()).toEqual(['live2', 'new']);
  });

  it('leaves archived tasks out until the user opts in, then asks for them', async () => {
    expect(posted.at(-1)).toMatchObject({ type: 'loadFinishedTasks' });
    expect(posted.at(-1)).not.toHaveProperty('archived');
    await press('Archived', 'Included');
    expect(posted.at(-1)).toMatchObject({ type: 'loadFinishedTasks', archived: true });
    acceptFinishedTasks({
      type: 'finishedTasks',
      archived: true,
      tasks: [...finished, { id: 'gone', ask: 'Archived work', origin: 'claude', completedAt: '2026-07-01T00:00:00Z', archived: true }],
    });
    await nextTick();
    expect(rows()).toEqual(['live1', 'live2', 'new', 'old', 'gone']);
  });
});
