// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardFinishedTask, BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: { type: string }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (msg: { type: string }) => posted.push(msg) }));

/** The list's end scrolling into view, on demand: `scrollToEnd()` reports every observed element. */
const observers = new Set<{ cb: IntersectionObserverCallback; els: Set<Element> }>();
vi.stubGlobal(
  'IntersectionObserver',
  class {
    private readonly entry: { cb: IntersectionObserverCallback; els: Set<Element> };
    constructor(cb: IntersectionObserverCallback) {
      this.entry = { cb, els: new Set() };
      observers.add(this.entry);
    }
    observe(el: Element) {
      this.entry.els.add(el);
    }
    disconnect() {
      this.entry.els.clear();
    }
  },
);
const scrollToEnd = async () => {
  for (const o of [...observers])
    for (const el of [...o.els])
      o.cb([{ isIntersecting: true, target: el } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
  await nextTick();
};

const { boardReady } = await import('./boot');
const { acceptFinishedTasks, finishedTasksStatus, resetFinishedTasks } = await import('./finished-tasks');
const { default: AllTasksTab } = await import('./components/AllTasksTab.vue');

/**
 * THE ALL TASKS TAB, mounted: every non-archived task (live from `tasks`, done from
 * `finishedTasks` — the host never sends an archived row in either), unfinished first, then by
 * completion date newest first, narrowed by text, by who started it, and by whether it has subtasks.
 */
/** The folder the tab is pointed at; its done-list answers carry it. */
const ROOT = '/work/a';
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  root: ROOT,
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
  {
    id: 'new',
    ask: 'Tidy the docs',
    origin: 'claude',
    createdAt: '2026-09-22T00:00:00Z',
    completedAt: '2026-09-25T00:00:00Z',
    parent: 'old',
  },
];

const rows = () =>
  within(screen.getByRole('list', { name: 'All tasks' }))
    .getAllByRole('listitem')
    .map(li => li.getAttribute('data-task-id'));

const press = (group: string, chip: string) =>
  fireEvent.click(within(screen.getByRole('group', { name: group })).getByRole('button', { name: chip }));

let view: ReturnType<typeof render>;
beforeEach(async () => {
  boardReady.value = true;
  view = render(AllTasksTab, { props: { snapshot, send: () => undefined } });
  // The tab asked for the done tasks on mount; this is the host's answer.
  expect(posted.at(-1)?.type).toBe('loadFinishedTasks');
  expect(finishedTasksStatus.value).toBe('loading');
  acceptFinishedTasks({ type: 'finishedTasks', root: ROOT, archived: false, offset: 0, total: finished.length, tasks: finished });
  await nextTick();
});
afterEach(() => {
  cleanup();
  observers.clear();
  boardReady.value = false;
  resetFinishedTasks();
});

describe('the All tasks tab', () => {
  // USER REPORT (msg:e5enzewi3jffdpkn53o4): coming from another folder showed no done tasks. The
  // request named no folder, so the host answered for the folder IT had active — the one left —
  // and the tab dropped that answer as another folder's. The request names its folder.
  it('asks for the done tasks of the folder it shows', () => {
    expect(posted.at(-1)).toMatchObject({ type: 'loadFinishedTasks', root: ROOT });
  });

  it('lists unfinished tasks first, then done ones by completion date, newest first', () => {
    expect(rows()).toEqual(['live1', 'live2', 'new', 'old']);
  });

  it('shows when each task was logged, and when each done one was completed', () => {
    const times = (id: string) => [...document.querySelectorAll(`li[data-task-id="${id}"] time`)];
    const stamps = (id: string) => times(id).map(t => t.getAttribute('datetime'));
    const line = (id: string) => times(id)[0]?.parentElement?.textContent?.replace(/\s+/g, ' ').trim();
    expect(stamps('live1')).toEqual(['2026-09-20T00:00:00Z']);
    expect(line('live1')).toMatch(/^Logged \S+/);
    expect(line('live1')).not.toContain('Completed');
    expect(stamps('new')).toEqual(['2026-09-22T00:00:00Z', '2026-09-25T00:00:00Z']);
    expect(line('new')).toMatch(/^Logged .+ · Completed \S+/);
    expect(stamps('old')).toEqual(['2026-08-01T00:00:00Z']);
    expect(line('old')).toMatch(/^Completed \S+/);
  });

  it('narrows by text', async () => {
    await fireEvent.update(screen.getByRole('searchbox'), 'login');
    expect(rows()).toEqual(['live1', 'live2']);
  });

  it('narrows by who started the task', async () => {
    await press('Started by', 'Harness');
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
      root: ROOT,
      archived: true,
      offset: 0,
      total: finished.length + 1,
      tasks: [...finished, { id: 'gone', ask: 'Archived work', origin: 'claude', completedAt: '2026-07-01T00:00:00Z', archived: true }],
    });
    await nextTick();
    expect(rows()).toEqual(['live1', 'live2', 'new', 'old', 'gone']);
  });
});

describe('the All tasks tab across a folder switch', () => {
  const B = '/work/b';
  const other: BoardSnapshot = {
    ...snapshot,
    root: B,
    tasks: [{ id: 'bLive', ask: 'Work of folder b', state: 'open', origin: 'user', createdAt: '2026-09-29T00:00:00Z' }],
  };

  it("drops the left folder's done rows at once, and its late answer, and asks for the new folder's", async () => {
    expect(rows()).toEqual(['live1', 'live2', 'new', 'old']);
    posted.length = 0;
    await view.rerender({ snapshot: other });
    expect(posted.at(-1)?.type).toBe('loadFinishedTasks');
    expect(rows()).toEqual(['bLive']);
    // The answer to the request made while the board still showed folder a lands after the switch.
    acceptFinishedTasks({ type: 'finishedTasks', root: ROOT, archived: false, offset: 0, total: finished.length, tasks: finished });
    await nextTick();
    expect(rows()).toEqual(['bLive']);
    acceptFinishedTasks({
      type: 'finishedTasks',
      root: B,
      archived: false,
      offset: 0,
      total: 1,
      tasks: [{ id: 'bDone', ask: 'Done in folder b', origin: 'user', completedAt: '2026-09-28T00:00:00Z' }],
    });
    await nextTick();
    expect(rows()).toEqual(['bLive', 'bDone']);
  });
});

describe('the All tasks tab with thousands of tasks', () => {
  const many = (n: number, prefix: string): BoardFinishedTask[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `${prefix}${i}`,
      ask: i % 2 ? 'Odd task' : 'Even task',
      origin: 'claude',
      completedAt: new Date(Date.UTC(2026, 0, 1) + (n - i) * 60_000).toISOString(),
    }));
  const liRows = () => document.querySelectorAll('ul[aria-label="All tasks"] > li');
  const shownCount = () => screen.getByText(/^Showing/).querySelector('span')?.textContent;

  beforeEach(async () => {
    acceptFinishedTasks({ type: 'finishedTasks', root: ROOT, archived: false, offset: 0, total: 5000, tasks: many(5000, 't') });
    await nextTick();
  });

  it('puts one block of rows in the DOM, not one per task', () => {
    expect(liRows().length).toBeLessThanOrEqual(200);
    expect(liRows().length).toBeGreaterThan(0);
    expect(shownCount()).toBe(String(liRows().length));
  });

  it('appends the next block when the end of the list scrolls into view, and keeps it', async () => {
    const first = liRows().length;
    await scrollToEnd();
    const grown = liRows().length;
    expect(grown).toBeGreaterThan(first);
    expect(grown).toBeLessThanOrEqual(first * 2);
    // Back at the top nothing is dropped: the count still matches the rows in the list.
    window.scrollTo(0, 0);
    await nextTick();
    expect(liRows().length).toBe(grown);
    expect(shownCount()).toBe(String(grown));
  });

  it('goes back to the first block when a filter changes', async () => {
    const first = liRows().length;
    await scrollToEnd();
    await scrollToEnd();
    expect(liRows().length).toBeGreaterThan(first);
    await fireEvent.update(screen.getByRole('searchbox'), 'odd');
    expect(liRows().length).toBeLessThanOrEqual(first);
    expect([...liRows()].every(li => li.textContent?.includes('Odd task'))).toBe(true);
    await press('Started by', 'You');
    await press('Started by', 'Anyone');
    expect(liRows().length).toBeLessThanOrEqual(first);
  });

  it('shows a task that arrives after the tab opened, without a reload', async () => {
    cleanup();
    const view = render(AllTasksTab, { props: { snapshot, send: () => undefined } });
    await nextTick();
    const arrived = { id: 'fresh', ask: 'Brand new task', state: 'open', origin: 'user', createdAt: '2026-09-29T00:00:00Z' } as const;
    await view.rerender({ snapshot: { ...snapshot, tasks: [arrived, ...snapshot.tasks] }, send: () => undefined });
    expect(liRows()[0]?.getAttribute('data-task-id')).toBe('fresh');
    expect(liRows().length).toBeLessThanOrEqual(200);
  });
});
