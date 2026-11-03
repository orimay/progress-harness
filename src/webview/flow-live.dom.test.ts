// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const { boardReady } = await import('./boot');
const { default: FlowTab } = await import('./components/FlowTab.vue');

/**
 * USER REPORT, 2026-11-03: flow showed two tasks done; a window reload showed two waiting and one
 * being worked on. The flow must follow every new snapshot, not only the first one it mounted with.
 */
const task = (id: string, state: string): BoardTask => ({ id, state, stateRaw: state, summary: id }) as unknown as BoardTask;

const board = (tasks: BoardTask[], counts: Partial<BoardSnapshot['counts']>): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  counts: { ...EMPTY_BOARD.counts, open: 0, active: 0, validating: 0, blocked: 0, parked: 0, questions: 0, ...counts },
  tasks,
});

const stop = (label: string) => screen.getByLabelText(new RegExp(`^${label}: `)).getAttribute('aria-label');

const settle = async () => {
  for (let i = 0; i < 4; i++) await nextTick();
};

afterEach(cleanup);

describe('flow follows task state changes live', () => {
  it('shows the current states after each change, matching a fresh mount', async () => {
    boardReady.value = true;
    const first = board([task('a', 'open'), task('b', 'open'), task('c', 'open')], { open: 3 });
    const { rerender } = render(FlowTab, { props: { snapshot: first } });
    await settle();
    expect(stop('Ready to work')).toMatch(/^Ready to work: 3/);

    const second = board([task('a', 'in_progress'), task('b', 'open'), task('c', 'open')], { open: 2, active: 1 });
    await rerender({ snapshot: second });
    await settle();
    expect(stop('Being worked on')).toMatch(/^Being worked on: 1/);
    expect(stop('Ready to work')).toMatch(/^Ready to work: 2/);

    const third = board([task('b', 'questions'), task('c', 'questions'), task('d', 'in_progress')], {
      active: 1,
      parked: 2,
      questions: 2,
      doneSession: 1,
    });
    await rerender({ snapshot: third });
    await settle();
    const live = ['Ready to work', 'Being worked on', 'Waiting on you', 'Finished here'].map(stop);

    cleanup();
    render(FlowTab, { props: { snapshot: third } });
    await settle();
    expect(live).toEqual(['Ready to work', 'Being worked on', 'Waiting on you', 'Finished here'].map(stop));
    expect(live[2]).toMatch(/^Waiting on you: 2/);
  });
});
