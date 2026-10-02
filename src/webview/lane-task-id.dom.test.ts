// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/vue';
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardAgent, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import RightNowPanel from './components/RightNowPanel.vue';

/**
 * EVERY LANE NAMES ITS TASK BY ID. User report, 2026-10-02: "validate lane always shows task id,
 * but task lane does not (but it should, the same way)". The task row printed the summary alone;
 * the validate row printed the bare id because its task is often not on the task list.
 */

afterEach(cleanup);

const task: BoardTask = {
  id: 'hrrh',
  ask: 'Show task id on task-lane worker rows',
  summary: 'Task id on task-lane rows',
  state: 'in_progress',
  stateRaw: 'in_progress',
};

function rows(agents: BoardAgent[], tasks: BoardTask[]) {
  const { container } = render(RightNowPanel, {
    props: { lane: EMPTY_BOARD.lane, agents, tasks, counts: EMPTY_BOARD.counts },
  });
  const row = (name: string) =>
    [...container.querySelectorAll('span')].find(s => s.textContent === name)!.parentElement!;
  return { task: row('worker-task'), validate: row('worker-validate') };
}

const worker = (role: 'task' | 'validate', taskId: string, taskSummary?: string): BoardAgent => ({
  name: `worker-${role}`,
  role,
  alive: true,
  briefed: 'recording progress',
  taskId,
  taskSummary,
});

describe('the task on a worker row', () => {
  it('starts with the task id on both lanes, in the same form', () => {
    const { task: t, validate: v } = rows(
      [worker('task', 'hrrh', task.summary), worker('validate', 'vq7')],
      [task],
    );
    const chip = (row: HTMLElement) => row.lastElementChild!.textContent!.trim();
    expect(chip(t)).toBe('hrrh · Task id on task-lane rows');
    expect(chip(v)).toBe('vq7');
  });

  it('prints the id identically when both lanes are on the same task', () => {
    const { task: t, validate: v } = rows(
      [worker('task', 'hrrh', task.summary), worker('validate', 'hrrh', task.summary)],
      [task],
    );
    expect(t.lastElementChild!.textContent!.trim()).toBe(v.lastElementChild!.textContent!.trim());
    expect(t.lastElementChild!.textContent).toContain('hrrh');
  });
});
