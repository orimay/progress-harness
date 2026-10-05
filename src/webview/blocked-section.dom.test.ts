// @vitest-environment happy-dom
import { cleanup, render, screen, within } from '@testing-library/vue';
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

describe('the Blocked section of the Tasks tab', () => {
  it('says on every card what holds it and why, with the blocked pill, and counts its cards', () => {
    boardReady.value = true;
    render(TasksTab, { props: { snapshot, send: () => undefined } });
    const section = screen.getByRole('region', { name: /^Blocked/ });
    const cards = within(section).getAllByRole('button', { name: /^Expand task: / });
    expect(cards).toHaveLength(4);
    expect(within(section).getByRole('heading').textContent).toMatch(/Blocked\s*4/);

    const said = cards.map(c => c.getAttribute('aria-label')!);
    expect(said.find(s => s.includes('Grandchild waiting on CI'))).toContain(
      'Blocked: deferred on ci: pipeline running',
    );
    for (const title of ['Middle parent', 'Top parent'])
      expect(said.find(s => s.startsWith(`Expand task: ${title}`))).toContain(
        'Blocked on subtask grandchildaa Grandchild waiting on CI — deferred on ci: pipeline running',
      );
    expect(said.find(s => s.startsWith('Expand task: Waits on ready work'))).toContain(
      'Blocked on blocker workaaaaaaaa Ready work — it must finish first',
    );

    // Painted, not only spoken: one line per card, and every pill reads `blocked`.
    expect(within(section).getAllByText(/^Blocked(:| on )/)).toHaveLength(4);
    expect(within(section).getAllByText('blocked', { exact: true })).toHaveLength(4);
    expect(within(section).queryByText('open', { exact: true })).toBeNull();
  });
});
