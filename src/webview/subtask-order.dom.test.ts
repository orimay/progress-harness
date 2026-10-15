// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h } from 'vue';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));
const { applySnapshot } = await import('./board-store');
const { EMPTY_BOARD } = await import('../shared/empty-board.ts');
const { default: TaskFamily } = await import('./components/TaskFamily.vue');
const { default: TaskRow } = await import('./components/TaskRow.vue');
const { taskTree } = await import('./task-order.ts');

/**
 * USER REPORT msg:77h76wqxptx82fzdj9g0: a folded-open task listed its subtasks "running, blocked,
 * open. Must be running, open, blocked, in order the tasks are worked on!" — the root list already
 * did. Same for the subtasks a self-expanded task lists, which also show their status by colour.
 */
const task = (over: Partial<BoardTask> & { id: string }): BoardTask => ({
  ask: `task ${over.id}`,
  state: 'open',
  createdAt: '2026-09-01T00:00:00Z',
  ...over,
});
const parentRef = (id: string) => ({ id, summary: `task ${id}` });

afterEach(cleanup);

/** Every subtask under `epic`; the blocked one leads the serve order and holds open work, the
 *  trap the report hit: a subtree's earliest place alone put it before its open sibling. */
const tasks = [
  task({ id: 'epic', state: 'in_progress', serveIndex: 9 }),
  task({ id: 'stuck', state: 'blocked', parent: parentRef('epic'), serveIndex: 4 }),
  task({ id: 'inner', parent: parentRef('stuck'), serveIndex: 0 }),
  task({ id: 'held', held: true, parent: parentRef('epic'), serveIndex: 1 }),
  task({ id: 'next', parent: parentRef('epic'), serveIndex: 5 }),
  task({ id: 'run', state: 'in_progress', parent: parentRef('epic'), serveIndex: 6 }),
];

describe('subtasks under a folded-open task', () => {
  it('list running, open, blocked', () => {
    const [family] = taskTree(tasks);
    render(TaskFamily, {
      props: { family, isOpen: () => true, toggle: () => undefined },
      slots: { row: ({ task: t }: { task: BoardTask }) => h('p', t.id) },
    });
    const rail = screen.getByRole('group', { name: 'Subtasks of task epic' });
    const ids = within(rail).getAllByText(/^(run|next|stuck|held)$/).map(p => p.textContent);
    expect(ids).toEqual(['run', 'next', 'stuck', 'held']);
  });

  it('puts a blocked subtask with running work inside before an open one', () => {
    const [family] = taskTree([
      task({ id: 'epic', serveIndex: 9 }),
      task({ id: 'next', parent: parentRef('epic'), serveIndex: 0 }),
      task({ id: 'stuck', state: 'blocked', parent: parentRef('epic'), serveIndex: 2 }),
      task({ id: 'inner', state: 'in_progress', parent: parentRef('stuck'), serveIndex: 1 }),
    ]);
    expect(family.children.map(c => c.root.id)).toEqual(['stuck', 'next']);
  });
});

describe('subtasks a self-expanded task lists', () => {
  const epic = {
    ...tasks[0],
    children: 4,
    subtasks: ['stuck', 'held', 'next', 'run'].map(parentRef),
  };

  /** Opens `t`'s card and its subtask section; returns the subtask links in painted order. */
  async function subtaskLinks(t: BoardTask): Promise<HTMLElement[]> {
    render(TaskRow, { props: { task: t, send: () => undefined } });
    await fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]);
    await fireEvent.click(screen.getByRole('button', { name: /^Subtasks \(/ }));
    return screen.getAllByRole('button', { name: /^Open subtask task: / });
  }

  async function listed(): Promise<HTMLElement[]> {
    applySnapshot({ ...EMPTY_BOARD, tasks: [epic, ...tasks.slice(1)] });
    return subtaskLinks(epic);
  }

  it('list running, open, blocked', async () => {
    expect((await listed()).map(b => b.textContent?.trim())).toEqual([
      'task run',
      'task next',
      'task stuck',
      'task held',
    ]);
  });

  it('show each one’s status by colour', async () => {
    const [run, next, stuck, held] = await listed();
    expect(run.className).toContain('text-emerald-300');
    expect(next.className).toContain('text-sky-300');
    expect(stuck.className).toContain('text-yellow-300');
    expect(held.className).toContain('text-yellow-300');
  });

  it('keeps the host order for subtasks the board has no row for', async () => {
    applySnapshot({ ...EMPTY_BOARD, tasks: [] });
    const lone = { ...epic, subtasks: [parentRef('gone'), parentRef('run')] };
    const names = (await subtaskLinks(lone)).map(b => b.textContent?.trim());
    expect(names).toEqual(['task gone', 'task run']);
  });
});
