// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/vue';
import { afterEach, describe, expect, it } from 'vitest';
import { h } from 'vue';
import type { BoardTask } from '../shared/protocol.ts';
import TaskFamily from './components/TaskFamily.vue';
import { taskTree } from './task-order.ts';

/**
 * USER REQUEST msg:zitcru2k9c08l2c2y5dc: "highlight the arrow that expands the list if it has the
 * running task inside. And if it has blockers and not running inside, then make it yellow".
 */
const task = (over: Partial<BoardTask> & { id: string }): BoardTask => ({
  ask: `task ${over.id}`,
  state: 'open',
  createdAt: '2026-09-01T00:00:00Z',
  ...over,
});
const parentRef = (id: string) => ({ id, summary: `task ${id}` });

afterEach(cleanup);

/** Paints the one family `tasks` make, every branch collapsed; returns the root's chevron. */
function chevron(tasks: BoardTask[]): HTMLElement {
  const [family] = taskTree(tasks);
  const view = render(TaskFamily, {
    props: { family, isOpen: () => false, toggle: () => undefined },
    slots: { row: ({ task: t }: { task: BoardTask }) => h('p', t.id) },
  });
  return view.getByRole('button', { name: /subtasks of task epic/ });
}

describe('a branch chevron says what runs or waits inside it', () => {
  it('is green on a collapsed branch with a running grandchild, even beside a blocked one', () => {
    const c = chevron([
      task({ id: 'epic', serveIndex: 3 }),
      task({ id: 'sub', parent: parentRef('epic'), serveIndex: 2 }),
      task({ id: 'run', state: 'in_progress', parent: parentRef('sub'), serveIndex: 1 }),
      task({ id: 'stuck', state: 'blocked', parent: parentRef('epic'), serveIndex: 0 }),
    ]);
    expect(c.className).toContain('text-emerald-300');
    expect(c.className).not.toContain('text-yellow-300');
    expect(c.className).not.toContain('text-zinc-450');
  });

  it('is yellow on a branch with a blocked or held subtask and none running', () => {
    for (const stuck of [{ state: 'blocked' }, { held: true }] as Partial<BoardTask>[]) {
      const c = chevron([
        task({ id: 'epic', serveIndex: 1 }),
        task({ id: 'sub', parent: parentRef('epic'), serveIndex: 0, ...stuck }),
      ]);
      expect(c.className).toContain('text-yellow-300');
      expect(c.className).not.toContain('text-emerald-300');
      cleanup();
    }
  });

  it('is blue on a branch with open subtasks and none running or blocked', () => {
    const c = chevron([
      task({ id: 'epic', serveIndex: 2 }),
      task({ id: 'sub', parent: parentRef('epic'), serveIndex: 1 }),
      task({ id: 'check', state: 'validating', parent: parentRef('epic'), serveIndex: 0 }),
    ]);
    expect(c.className).toContain('text-sky-300');
    expect(c.className).not.toContain('text-yellow-300');
    expect(c.className).not.toContain('text-emerald-300');
  });

  it('is yellow, not blue, when a blocked subtask sits beside an open one', () => {
    const c = chevron([
      task({ id: 'epic', serveIndex: 2 }),
      task({ id: 'sub', parent: parentRef('epic'), serveIndex: 0 }),
      task({ id: 'stuck', state: 'blocked', parent: parentRef('epic'), serveIndex: 1 }),
    ]);
    expect(c.className).toContain('text-yellow-300');
    expect(c.className).not.toContain('text-sky-300');
  });

  it('stays muted on a branch with none of the three — the row running itself does not count', () => {
    const c = chevron([
      task({ id: 'epic', state: 'in_progress', serveIndex: 1 }),
      task({ id: 'check', state: 'validating', parent: parentRef('epic'), serveIndex: 0 }),
    ]);
    expect(c.className).toContain('text-zinc-450');
    expect(c.className).not.toContain('text-emerald-300');
    expect(c.className).not.toContain('text-yellow-300');
    expect(c.className).not.toContain('text-sky-300');
  });
});
