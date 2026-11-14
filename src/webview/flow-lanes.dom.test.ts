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


const settle = async () => {
  for (let i = 0; i < 4; i++) await nextTick();
};
const parallelBoard = (): BoardSnapshot => ({
  ...board([task('a', 'in_progress'), task('b', 'in_progress'), task('c', 'in_progress')], { active: 3 }),
  lane: {
    ...EMPTY_BOARD.lane,
    parallel: {
      on: true,
      lanes: 4,
      taskLanes: [{ taskId: 'a' }, { taskId: 'b' }, { taskId: 'c' }],
      weave: { queue: ['q1', 'q2'], current: { taskId: 'w1', kind: 'landing' }, held: [] },
    },
  },
});

afterEach(cleanup);

describe('flow shows parallel lanes', () => {
  it('draws a chip per lane inside Being worked on, and the weaver as its own Landing stop', async () => {
    boardReady.value = true;
    render(FlowTab, { props: { snapshot: parallelBoard() } });
    await settle();
    expect(screen.getAllByLabelText(/^Task lane \d/).map(e => e.getAttribute('aria-label'))).toEqual([
      'Task lane 1: a',
      'Task lane 2: b',
      'Task lane 3: c',
      'Task lane 4: idle',
    ]);
    // Inside "Being worked on", not cards of their own.
    const active = screen.getByLabelText(/^Being worked on:/);
    expect(active.contains(screen.getByLabelText('Task lane 1: a'))).toBe(true);
    // task -> validate -> weave: the weaver is a stop after Being checked, never inside the task card.
    expect(screen.queryByLabelText(/^Weave lane: /)).toBeNull();
    expect(screen.getByLabelText(/^Landing: 3/)).toBeTruthy();
  });

  // USER REPORT, 2026-11-14: "1 being worked on" over three idle chips — workers adopted after a
  // reload are not in the supervisor's taskLanes, but they are live task agents.
  it('counts and names live task workers the supervisor did not spawn', async () => {
    boardReady.value = true;
    const b = parallelBoard();
    b.lane.parallel = { on: true, lanes: 3, taskLanes: [], weave: { queue: [], held: [] } };
    b.counts.active = 1;
    b.agents = ['a', 'b', 'c'].map(id => ({ name: id, role: 'task', alive: true, taskId: id }) as unknown as (typeof b.agents)[number]);
    render(FlowTab, { props: { snapshot: b } });
    await settle();
    expect(screen.getAllByLabelText(/^Task lane \d/).map(e => e.getAttribute('aria-label'))).toEqual([
      'Task lane 1: a',
      'Task lane 2: b',
      'Task lane 3: c',
    ]);
    expect(screen.getByLabelText(/^Being worked on:/).textContent).toMatch(/^\s*3/);
  });

});
