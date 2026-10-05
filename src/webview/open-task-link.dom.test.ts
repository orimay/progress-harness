// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: { type: string; taskId?: string }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (msg: { type: string }) => posted.push(msg) }));
const scrolled: { el: Element; arg: unknown }[] = [];
Element.prototype.scrollIntoView = function (this: Element, arg?: unknown) {
  scrolled.push({ el: this, arg });
};

const { boardReady } = await import('./boot');
const { focusedTaskId, openTask } = await import('./nav');
const { acceptLinkedTask, resetLinkedTasks } = await import('./linked-task');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * FOLLOWING A LINK ALWAYS SHOWS THE TASK (user note `dxd4d5dc`): a live task the filter hides, a
 * done task and an archived one — none of the last two is on the snapshot — each end up painted
 * and expanded on the Tasks tab.
 */
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  tasks: [
    { id: 'live1', ask: 'Fix the login bug', state: 'open', origin: 'user' },
    { id: 'live2', ask: 'Write the docs', state: 'open', origin: 'user' },
  ],
};

/** The header button of the task whose ask is `ask` — the element that says whether it is open. */
const header = (ask: string, scope: HTMLElement = document.body) =>
  Array.from(scope.querySelectorAll<HTMLElement>('button[aria-expanded]')).find(b =>
    b.getAttribute('title')?.includes(ask),
  );

beforeEach(() => {
  boardReady.value = true;
  render(TasksTab, { props: { snapshot, send: () => undefined } });
});
afterEach(() => {
  cleanup();
  boardReady.value = false;
  focusedTaskId.value = null;
  resetLinkedTasks();
  posted.length = 0;
  scrolled.length = 0;
});

describe('openTask on the Tasks tab', () => {
  it('shows a live task the filter hides, expanded, by dropping the filter', async () => {
    await fireEvent.update(screen.getByRole('searchbox', { name: /Find a task/ }), 'docs');
    expect(header('Fix the login bug')).toBeUndefined();

    openTask('live1');
    await nextTick();
    await nextTick();

    expect(header('Fix the login bug')?.getAttribute('aria-expanded')).toBe('true');
    expect(posted.some(m => m.type === 'loadTask')).toBe(false);
  });

  it('scrolls the opened task to the top of the list, not its middle', async () => {
    openTask('live2');
    await nextTick();
    await nextTick();

    const last = scrolled.at(-1);
    expect(last?.el.contains(header('Write the docs') ?? null)).toBe(true);
    expect(last?.arg).toMatchObject({ block: 'start' });
  });

  // msg:y70wdv12v1cyc8l8vkrh: a blue ring with no reason on it reads as a bug. The ringed card says
  // why, and the ring means nothing but "a link opened this".
  it('labels the blue-ringed card as opened from a link, and rings no other card', async () => {
    openTask('live2');
    await nextTick();
    await nextTick();

    const cards = Array.from(document.querySelectorAll('article'));
    const ringed = cards.filter(c => c.className.includes('border-sky-500'));
    expect(ringed).toHaveLength(1);
    expect(ringed[0]?.contains(header('Write the docs') ?? null)).toBe(true);
    const pill = within(ringed[0] as HTMLElement).getByText('from link');
    expect(pill.getAttribute('title')).toMatch(/Opened from a link .* ringed blue/);
    expect(header('Write the docs')?.getAttribute('aria-label')).toContain('Opened from a link');

    const other = cards.find(c => c.contains(header('Fix the login bug') ?? null)) as HTMLElement;
    expect(within(other).queryByText('from link')).toBeNull();
  });

  const offList: [string, BoardTask][] = [
    ['done', { id: 'done1', ask: 'Rename a helper', state: 'done', stateRaw: 'done', origin: 'claude' }],
    ['archived', { id: 'arch1', ask: 'Old umbrella', state: 'done', stateRaw: 'archived', origin: 'claude' }],
  ];

  it.each(offList)('fetches a %s task and shows it expanded', async (_kind, task) => {
    openTask(task.id);
    await nextTick();

    expect(posted.at(-1)).toMatchObject({ type: 'loadTask', taskId: task.id });
    const section = screen.getByRole('region', { name: 'Opened from a link' });
    expect(within(section).getByText(`Loading task ${task.id}…`)).toBeTruthy();

    acceptLinkedTask({ type: 'task', task });
    await nextTick();
    await nextTick();

    expect(header(task.ask, section)?.getAttribute('aria-expanded')).toBe('true');
  });
});
