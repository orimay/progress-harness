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

  it('ON: live task workers the supervisor did not spawn fill lanes inside the task lane, idle slots pad it', () => {
    const c = render(RightNowPanel, {
      props: {
        lane: { ...EMPTY_BOARD.lane, parallel: { on: true, lanes: 3, taskLanes: [], weave: { queue: [], held: [] } } },
        agents: [{ name: 'w1', role: 'task', alive: true, taskId: 'aaa1' }] as never,
        tasks: [],
        counts: EMPTY_BOARD.counts,
      },
    }).container;
    expect([...c.querySelectorAll('[data-task-lane]')].map(r => r.getAttribute('data-task-lane')).sort()).toEqual(['aaa1', 'idle', 'idle']);
    expect(c.querySelector('[data-parallel-mode]')!.textContent).toContain('1 of 3 task lanes busy');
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

  const lanePanel = (parallel: Record<string, unknown>) =>
    render(RightNowPanel, {
      props: {
        lane: { ...EMPTY_BOARD.lane, parallel: { taskLanes: [], weave: { queue: [], held: [] }, ...parallel } as never },
        agents: [],
        tasks: [],
        counts: EMPTY_BOARD.counts,
      },
    });

  it('one lane: the reason shows, and the lane count is set right there', async () => {
    const r = lanePanel({ on: false, wanted: 1, lanesWhy: 'setting progressHarness.taskLanes is 1' });
    expect(r.container.querySelector('[data-lanes-why]')!.textContent).toContain('taskLanes is 1');
    const input = r.container.querySelector<HTMLInputElement>('[data-lane-count]')!;
    expect(input.value).toBe('1');
    await fireEvent.update(input, '3');
    await fireEvent.change(input);
    expect(r.emitted().setTaskLanes).toEqual([[3]]);
  });

  it('lane count while parallel is on: shows the wanted count, lowering emits it', async () => {
    const r = lanePanel({ on: true, wanted: 4, taskLanes: [{ taskId: 'a' }, { taskId: 'b' }] });
    const input = r.container.querySelector<HTMLInputElement>('[data-lane-count]')!;
    expect(input.value).toBe('4');
    await fireEvent.update(input, '1');
    await fireEvent.change(input);
    expect(r.emitted().setTaskLanes).toEqual([[1]]);
  });

  it('lane count rejects 0, negative, fractional, blank and unchanged values', async () => {
    const r = lanePanel({ on: true, wanted: 2 });
    const input = r.container.querySelector<HTMLInputElement>('[data-lane-count]')!;
    for (const v of ['0', '-1', '1.5', '', '2']) {
      await fireEvent.update(input, v);
      await fireEvent.change(input);
    }
    expect(r.emitted().setTaskLanes).toBeUndefined();
  });

  it('no wanted count from the host: no lane-count input', () => {
    const r = lanePanel({ on: false, lanesWhy: 'capacity: x' });
    expect(r.container.querySelector('[data-lane-count]')).toBeNull();
  });

  it('one lane with no reason given: no reason line', () => {
    const c = panel({ on: false, taskLanes: [], weave: { queue: [], held: [] } });
    expect(c.querySelector('[data-lanes-why]')).toBeNull();
  });
});

describe('per-lane elapsed timers', () => {
  const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  const lanes = (taskLanes: LaneState['parallel'] extends infer P ? P extends { taskLanes: infer T } ? T : never : never) =>
    ({ lane: { ...EMPTY_BOARD.lane, parallel: { on: true, lanes: 3, taskLanes, weave: { queue: [], held: [] } } }, agents: [], tasks: [], counts: EMPTY_BOARD.counts });
  const elapsed = (c: Element) =>
    Object.fromEntries([...c.querySelectorAll('[data-task-lane]')].map(r => [r.getAttribute('data-task-lane'), r.querySelector('[data-lane-elapsed]')?.textContent?.trim() ?? null]));

  it('two lanes started apart each show their own time; an idle lane shows none', () => {
    const c = render(RightNowPanel, { props: lanes([{ taskId: 'aaa1', startedAt: ago(125) }, { taskId: 'bbb2', startedAt: ago(10) }]) as never }).container;
    const e = elapsed(c);
    expect(e.aaa1).toMatch(/^2m 0\ds$/);
    expect(e.bbb2).toMatch(/^(9|1\d)s$/);
    expect(e.idle).toBeNull();
  });

  it('a worker card shows time from its own start; a lane that switches task restarts', async () => {
    const r = render(RightNowPanel, {
      props: { ...lanes([{ taskId: 'aaa1', startedAt: ago(300) }]), agents: [{ name: 'w1', role: 'task', alive: true, taskId: 'aaa1', startedAt: ago(300) }] } as never,
    });
    expect(elapsed(r.container).aaa1).toMatch(/^(4m 5\d|5m 0\d)s$/);
    await r.rerender({ ...lanes([{ taskId: 'ccc3', startedAt: ago(3) }]), agents: [{ name: 'w2', role: 'task', alive: true, taskId: 'ccc3', startedAt: ago(3) }] } as never);
    const e = elapsed(r.container);
    expect(e.aaa1).toBeUndefined();
    expect(e.ccc3).toMatch(/^\ds$/);
  });
});
