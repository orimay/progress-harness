// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * USER MESSAGE msg:5zhpkgzhpmcqww6wro8h: "Not clear who of them is blocked and why". A deferred
 * grandchild holds both its parents; a third task waits on an open one.
 */
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  root: '/work/a',
  tasks: [
    { id: 'workaaaaaaaa', ask: 'Ready work', state: 'open', stateRaw: 'open', serveIndex: 0 },
    {
      id: 'grandchildaa',
      ask: 'Grandchild waiting on CI',
      state: 'open',
      stateRaw: 'open',
      serveIndex: 1,
      held: true,
      parent: { id: 'parentaaaaaa', summary: 'Middle parent' },
      ancestors: ['parentaaaaaa', 'rootaaaaaaaa'],
      heldBy: { id: 'grandchildaa', summary: 'Grandchild waiting on CI', via: 'self', why: 'deferred on ci: pipeline running' },
    },
    {
      id: 'parentaaaaaa',
      ask: 'Middle parent',
      state: 'open',
      stateRaw: 'open',
      serveIndex: 2,
      held: true,
      parent: { id: 'rootaaaaaaaa', summary: 'Top parent' },
      ancestors: ['rootaaaaaaaa'],
      heldBy: { id: 'grandchildaa', summary: 'Grandchild waiting on CI', via: 'subtask', why: 'deferred on ci: pipeline running' },
    },
    {
      id: 'rootaaaaaaaa',
      ask: 'Top parent',
      state: 'open',
      stateRaw: 'open',
      serveIndex: 3,
      held: true,
      heldBy: { id: 'grandchildaa', summary: 'Grandchild waiting on CI', via: 'subtask', why: 'deferred on ci: pipeline running' },
    },
    {
      id: 'waiteraaaaaa',
      ask: 'Waits on ready work',
      state: 'open',
      stateRaw: 'open',
      serveIndex: 4,
      held: true,
      heldBy: { id: 'workaaaaaaaa', summary: 'Ready work', via: 'blocker', why: 'it must finish first' },
    },
  ],
};

afterEach(() => {
  cleanup();
  boardReady.value = false;
});

const expand = (title: string) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Expand \\d+ subtasks of ${title}$`) }));
const cardTitles = () =>
  screen
    .getAllByRole('button', { name: /^Expand task: / })
    .map(c => c.getAttribute('aria-label')!.replace(/^Expand task: /, '').split(/\. | — /)[0]);

/**
 * USER MESSAGE msg:sanpyhqka2a8umzrkhe9: "blocked also shouldn't be under a separate section … I
 * can't see why the current task is not progressing, since blocked subitems are moved out to a
 * separate list". Blocked tasks sit in the one tree, folded with their branch unless it runs.
 */
describe('blocked tasks on the Tasks tab', () => {
  it('has no Blocked section — blocked cards sit in the one task list', () => {
    boardReady.value = true;
    render(TasksTab, { props: { snapshot, send: () => undefined } });
    expect(screen.queryByRole('region', { name: /^Blocked/ })).toBeNull();
    expect(screen.getByRole('region', { name: 'Tasks — 5' })).toBeTruthy();
  });

  it('says on every card what holds it and why, with the blocked pill', async () => {
    boardReady.value = true;
    render(TasksTab, { props: { snapshot, send: () => undefined } });
    // No task here is running, so the branch is folded until the reader opens it.
    expect(screen.queryByRole('button', { name: /^Expand task: Middle parent/ })).toBeNull();
    await expand('Top parent');
    await expand('Middle parent');
    const list = screen.getByRole('region', { name: 'Tasks — 5' });
    const cards = within(list).getAllByRole('button', { name: /^Expand task: / });
    expect(cards).toHaveLength(5);

    const said = cards.map(c => c.getAttribute('aria-label')!);
    expect(said.find(s => s.startsWith('Expand task: Grandchild waiting on CI'))).toContain(
      'Blocked: deferred on ci: pipeline running',
    );
    for (const title of ['Middle parent', 'Top parent'])
      expect(said.find(s => s.startsWith(`Expand task: ${title}`))).toContain(
        'Blocked on subtask grandchildaa Grandchild waiting on CI — deferred on ci: pipeline running',
      );
    expect(said.find(s => s.startsWith('Expand task: Waits on ready work'))).toContain(
      'Blocked on blocker workaaaaaaaa Ready work — it must finish first',
    );

    // Painted, not only spoken: one line per blocked card, and every blocked pill reads `blocked`.
    expect(within(list).getAllByText(/^Blocked(:| on )/)).toHaveLength(4);
    expect(within(list).getAllByText('blocked', { exact: true })).toHaveLength(4);
  });

  it('orders the list in progress, then open, then blocked', () => {
    boardReady.value = true;
    render(TasksTab, {
      props: {
        snapshot: {
          ...snapshot,
          tasks: [
            ...snapshot.tasks,
            { id: 'runningaaaaa', ask: 'Running work', state: 'in_progress', stateRaw: 'in_progress', serveIndex: 9 },
          ],
        },
        send: () => undefined,
      },
    });
    expect(cardTitles()).toEqual(['Running work', 'Ready work', 'Top parent', 'Waits on ready work']);
  });

  it('opens the running task’s branch by default, showing the blocked subtask that holds it', () => {
    boardReady.value = true;
    render(TasksTab, {
      props: {
        snapshot: {
          ...EMPTY_BOARD,
          root: '/work/a',
          tasks: [
            { id: 'runningaaaaa', ask: 'Running work', state: 'in_progress', stateRaw: 'in_progress', serveIndex: 0 },
            {
              id: 'stuckaaaaaaa',
              ask: 'Stuck subtask',
              state: 'open',
              stateRaw: 'open',
              serveIndex: 1,
              held: true,
              parent: { id: 'runningaaaaa', summary: 'Running work' },
              ancestors: ['runningaaaaa'],
              heldBy: { id: 'stuckaaaaaaa', summary: 'Stuck subtask', via: 'self', why: 'question for the user' },
            },
            { id: 'otheraaaaaaa', ask: 'Other epic', state: 'open', stateRaw: 'open', serveIndex: 2 },
            {
              id: 'otherkidaaaa',
              ask: 'Other epic step',
              state: 'open',
              stateRaw: 'open',
              serveIndex: 3,
              parent: { id: 'otheraaaaaaa', summary: 'Other epic' },
              ancestors: ['otheraaaaaaa'],
            },
          ],
        },
        send: () => undefined,
      },
    });
    const rail = screen.getByRole('group', { name: 'Subtasks of Running work' });
    const stuck = within(rail).getByRole('button', { name: /^Expand task: Stuck subtask/ });
    expect(stuck.getAttribute('aria-label')).toContain('Blocked: question for the user');
    expect(screen.getByRole('button', { name: 'Collapse 1 subtasks of Running work' }).getAttribute('aria-expanded')).toBe('true');

    // A branch with nothing running starts folded.
    expect(screen.queryByRole('group', { name: 'Subtasks of Other epic' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Expand 1 subtasks of Other epic' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: /^Expand task: Other epic step/ })).toBeNull();
  });
});
