// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { acceptFinishedTasks, resetFinishedTasks } = await import('./finished-tasks');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * USER REPORT, msg:aoj9qpztfo307y3qcecy: "tasks should also list subtasks that were done (but it
 * must be clear they are done)". The live list carries no done task; the Tasks tab reads the done
 * list and paints each done subtask on its parent's rail, marked done.
 */
const ROOT = '/work/a';
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  root: ROOT,
  tasks: [
    { id: 'parentaaaaa', ask: 'Ship the release', state: 'open', stateRaw: 'open', serveIndex: 1 },
    {
      id: 'openchildaa',
      ask: 'Write the changelog',
      state: 'open',
      stateRaw: 'open',
      serveIndex: 0,
      parent: { id: 'parentaaaaa', summary: 'Ship the release' },
    },
  ],
};

const card = (title: string) =>
  screen.getByRole('button', { name: new RegExp(`^Expand task: ${title}`) }).closest('article')!;

afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetFinishedTasks();
});

describe('done subtasks on the Tasks tab', () => {
  it('lists a done subtask under its parent beside the open one, marked done', async () => {
    boardReady.value = true;
    render(TasksTab, { props: { snapshot, send: () => undefined } });
    acceptFinishedTasks({
      type: 'finishedTasks',
      root: ROOT,
      archived: false,
      offset: 0,
      total: 2,
      tasks: [
        { id: 'donechildaa', ask: 'Bump the version', origin: 'claude', parent: 'parentaaaaa' },
        // A done task with no painted parent stays off the list.
        { id: 'loneaaaaaaa', ask: 'Old unrelated work', origin: 'claude' },
      ],
    });
    await nextTick();

    // No task in this branch is running, so it starts folded (msg:sanpyhqka2a8umzrkhe9).
    expect(screen.queryByRole('group', { name: 'Subtasks of Ship the release' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Expand 2 subtasks of Ship the release' }));

    const rail = screen.getByRole('group', { name: 'Subtasks of Ship the release' });
    const open = card('Write the changelog');
    const done = card('Bump the version');
    expect(rail.contains(open)).toBe(true);
    expect(rail.contains(done)).toBe(true);
    expect(rail.contains(card('Ship the release'))).toBe(false);
    // Done goes to the end of the rail, out of the way of the open work.
    expect(open.compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Expand task: Old unrelated work/ })).toBeNull();

    // The done marker: its state pill reads done and the card steps back; the open one has neither.
    const pills = (el: Element) => [...el.querySelectorAll('span')].map(s => s.textContent?.trim().toLowerCase());
    expect(pills(done)).toContain('done');
    expect(pills(open)).not.toContain('done');
    expect(done.className).toContain('bg-zinc-900/15');
    expect(open.className).not.toContain('bg-zinc-900/15');
  });
});
