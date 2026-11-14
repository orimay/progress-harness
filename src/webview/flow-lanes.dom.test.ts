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
  it('draws a chip per lane and the weaver inside Being worked on', async () => {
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
    expect(active.contains(screen.getByLabelText(/^Weave lane: /))).toBe(true);
    expect(screen.getByLabelText(/^Weave lane: /).getAttribute('aria-label')).toBe('Weave lane: w1; queue q1, q2');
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

  it('splits Being checked into checking now and waiting', async () => {
    boardReady.value = true;
    const b = board([task('v1', 'validating'), task('v2', 'validating')], { validating: 2 });
    b.agents = [{ name: 'v', role: 'validate', alive: true, taskId: 'v1' }] as never;
    render(FlowTab, { props: { snapshot: b } });
    await settle();
    expect(document.querySelector('[data-checking-split]')!.textContent).toMatch(/1 checking now · 1 waiting/);
  });
});
