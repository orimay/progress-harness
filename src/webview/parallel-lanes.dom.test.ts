// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { afterEach, describe, expect, it } from 'vitest';
import type { LaneState } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import RightNowPanel from './components/RightNowPanel.vue';

/** PARALLEL ON: one row per task lane plus the weave lane; OFF: the single lane, and why it is off. */

afterEach(cleanup);

const panel = (parallel?: LaneState['parallel']) =>
  render(RightNowPanel, {
    props: { lane: { ...EMPTY_BOARD.lane, ...(parallel && { parallel }) }, agents: [], tasks: [], counts: EMPTY_BOARD.counts },
  }).container;

const on: LaneState['parallel'] = {
  on: true,
  taskLanes: [
    { taskId: 'aaa1', summary: 'First task' },
    { taskId: 'bbb2', summary: 'Second task' },
    { taskId: 'ccc3' },
  ],
  weave: {
    queue: ['ddd4', 'eee5'],
    current: { taskId: 'fff6', kind: 'resolution' },
    held: ['ggg7', 'hhh8'],
    question: { ask: 'Keep both header styles?', tasks: ['ggg7', 'hhh8'] },
  },
};

describe('parallel lanes on the board', () => {
  it('ON: one row per task lane, each naming its task', () => {
    const rows = [...panel(on).querySelectorAll('[data-task-lane]')];
    expect(rows.map(r => r.getAttribute('data-task-lane'))).toEqual(['aaa1', 'bbb2', 'ccc3']);
    expect(rows[0]!.textContent).toContain('First task');
  });

  it('ON: weave lane shows queue, current resolution, held tasks and linked question', () => {
    const w = panel(on).querySelector('[data-weave-lane]')!;
    expect(w).not.toBeNull();
    expect(w.querySelector('[data-weave="queue"]')!.textContent).toMatch(/ddd4.*eee5/);
    expect(w.querySelector('[data-weave="current"]')!.textContent).toMatch(/resolving.*fff6/i);
    expect(w.querySelector('[data-weave="held"]')!.textContent).toMatch(/ggg7.*hhh8/);
    expect(w.querySelector('[data-weave="question"]')!.textContent).toContain('Keep both header styles?');
  });

  it('ON: a landing reads as landing, an empty queue reads as empty', () => {
    const c = panel({ ...on, weave: { queue: [], current: { taskId: 'x1', kind: 'landing' }, held: [] } });
    expect(c.querySelector('[data-weave="current"]')!.textContent).toMatch(/landing.*x1/i);
    expect(c.querySelector('[data-weave="queue"]')!.textContent).toMatch(/empty/i);
    expect(c.querySelector('[data-weave="held"]')).toBeNull();
    expect(c.querySelector('[data-weave="question"]')).toBeNull();
  });

  it('OFF: single lane, no task-lane rows, no weave lane', () => {
    for (const c of [panel(), panel({ on: false, taskLanes: [], weave: { queue: [], held: [] } })]) {
      expect(c.querySelectorAll('[data-task-lane]').length).toBe(0);
      expect(c.querySelector('[data-weave-lane]')).toBeNull();
      expect(c.textContent).toContain('Task lane');
    }
  });

  it('OFF with an impossible-verdict: the reason is shown beside the mode', () => {
    const c = panel({ on: false, impossible: 'build writes to a shared global cache', taskLanes: [], weave: { queue: [], held: [] } });
    const mode = c.querySelector('[data-parallel-mode]')!;
    expect(mode.textContent).toMatch(/parallel off/i);
    expect(mode.textContent).toContain('build writes to a shared global cache');
  });

  it('one lane: the reason (setting vs capacity) shows, and its button asks to change the setting', async () => {
    const r = render(RightNowPanel, {
      props: {
        lane: {
          ...EMPTY_BOARD.lane,
          parallel: { on: false, lanesWhy: 'capacity: no passing self-test recorded', taskLanes: [], weave: { queue: [], held: [] } },
        },
        agents: [],
        tasks: [],
        counts: EMPTY_BOARD.counts,
      },
    });
    expect(r.container.querySelector('[data-lanes-why]')!.textContent).toContain('no passing self-test recorded');
    await fireEvent.click(r.container.querySelector('[data-lane-setting]')!);
    expect(r.emitted().openLaneSetting).toHaveLength(1);
  });

  it('one lane with no reason given: no reason line', () => {
    const c = panel({ on: false, taskLanes: [], weave: { queue: [], held: [] } });
    expect(c.querySelector('[data-lanes-why]')).toBeNull();
  });
});
