// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { activeTab, focusedTaskId } = await import('./nav');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * USER MESSAGE msg:z7k2dnn10yh11sanx4ds: "Blocked on subtask shouldn't show the full title. Rather a
 * link to the task that is a blocker, as a title no longer than two lines, with elipsis".
 */
const longTitle = 'Grandchild waiting on CI '.repeat(12).trim();
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  root: '/work/a',
  tasks: [
    { id: 'workaaaaaaaa', ask: 'Ready work', state: 'open', stateRaw: 'open', serveIndex: 0 },
    {
      id: 'parentaaaaaa',
      ask: 'Top parent',
      state: 'open',
      stateRaw: 'open',
      serveIndex: 1,
      held: true,
      heldBy: { id: 'grandchildaa', summary: longTitle, via: 'subtask', why: 'deferred on ci: pipeline running' },
    },
    {
      id: 'selfaaaaaaaa',
      ask: 'Deferred one',
      state: 'open',
      stateRaw: 'open',
      serveIndex: 2,
      held: true,
      heldBy: { id: 'selfaaaaaaaa', summary: 'Deferred one', via: 'self', why: 'deferred on ci' },
    },
  ],
};

afterEach(() => {
  cleanup();
  boardReady.value = false;
  focusedTaskId.value = null;
  activeTab.value = 'board';
});

const list = () => {
  boardReady.value = true;
  render(TasksTab, { props: { snapshot, send: () => undefined } });
  return screen.getByRole('region', { name: 'Tasks — 3' });
};

describe('a blocked row links its blocker', () => {
  it('paints the blocker as a link, not the full title in running text', () => {
    const link = within(list()).getByRole('button', { name: `Open blocking task: ${longTitle}` });
    expect(link.textContent!.trim()).toBe(longTitle);
    // The held line itself carries no id and no why — those live in the link's tooltip.
    const line = link.parentElement!;
    expect(line.textContent).not.toContain('grandchildaa');
    expect(line.textContent).not.toContain('deferred on ci');
    expect(link.getAttribute('title')).toContain('grandchildaa');
    expect(link.getAttribute('title')).toContain('deferred on ci: pipeline running');
  });

  it('clamps the link to two lines with an ellipsis', () => {
    const link = within(list()).getByRole('button', { name: `Open blocking task: ${longTitle}` });
    expect(link.className.split(/\s+/)).toContain('line-clamp-2');
  });

  it('opens the blocker on click', async () => {
    const link = within(list()).getByRole('button', { name: `Open blocking task: ${longTitle}` });
    await fireEvent.click(link);
    expect(focusedTaskId.value).toBe('grandchildaa');
    expect(activeTab.value).toBe('tasks');
  });

  it('a task blocked on itself gets no link', () => {
    const l = list();
    expect(within(l).getByText('Blocked: deferred on ci')).toBeTruthy();
    expect(within(l).queryAllByRole('button', { name: /^Open blocking task/ })).toHaveLength(1);
  });
});
