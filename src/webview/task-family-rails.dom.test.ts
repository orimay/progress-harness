// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/vue';
import { afterEach, describe, expect, it } from 'vitest';
import { h } from 'vue';
import type { BoardTask } from '../shared/protocol.ts';
import TaskFamily from './components/TaskFamily.vue';
import { taskTree } from './task-order.ts';

/**
 * USER REPORT, 2026-10-04: "Subtasks are under task line. But subtask of a subtask is not under
 * subtask's line. Each level must be visible". Every level draws its own rail, inside its parent's.
 */
const task = (over: Partial<BoardTask> & { id: string }): BoardTask => ({
  ask: `task ${over.id}`,
  state: 'open',
  createdAt: '2026-09-01T00:00:00Z',
  ...over,
});
const parentRef = (id: string) => ({ id, summary: `task ${id}` });

afterEach(cleanup);

/** Paints the one family `tasks` make, every branch open, each row a `<p>` named by its task id. */
function paint(tasks: BoardTask[]): HTMLElement {
  const [family] = taskTree(tasks);
  const view = render(TaskFamily, {
    props: { family, isOpen: () => true, toggle: () => undefined },
    slots: { row: ({ task: t }: { task: BoardTask }) => h('p', { 'data-id': t.id }, t.id) },
  });
  return view.container as HTMLElement;
}

const row = (root: HTMLElement, id: string) => root.querySelector(`[data-id="${id}"]`)!;
const rail = (root: HTMLElement, of: string) => root.querySelector(`[aria-label="Subtasks of task ${of}"]`)!;

describe('each nesting level in the Tasks tab draws its own rail', () => {
  it('puts a subtask of a subtask on that subtask’s rail, nested in the family’s rail', () => {
    const root = paint([
      task({ id: 'epic', serveIndex: 2 }),
      task({ id: 'sub', parent: parentRef('epic'), serveIndex: 1 }),
      task({ id: 'subsub', parent: parentRef('sub'), serveIndex: 0 }),
    ]);
    const epicRail = rail(root, 'epic');
    const subRail = rail(root, 'sub');
    expect(epicRail.contains(subRail)).toBe(true);
    expect(subRail.contains(row(root, 'subsub'))).toBe(true);
    expect(subRail.contains(row(root, 'sub'))).toBe(false);
    expect(epicRail.contains(row(root, 'sub'))).toBe(true);
    expect(epicRail.contains(row(root, 'epic'))).toBe(false);
    // Each rail is a drawn line, not just an indent.
    expect(epicRail.className).toContain('border-l-2');
    expect(subRail.className).toContain('border-l-2');
  });

  it('keeps a grandchild served apart from its parent one rail deeper than the subtasks beside it', () => {
    const root = paint([
      task({ id: 'epic', serveIndex: 3 }),
      task({ id: 'running-sub', state: 'in_progress', parent: parentRef('epic'), serveIndex: 2 }),
      task({ id: 'finding', parent: parentRef('running-sub'), serveIndex: 0 }),
      task({ id: 'open-sub', parent: parentRef('epic'), serveIndex: 1 }),
    ]);
    const epicRail = rail(root, 'epic');
    const findingRail = row(root, 'finding').closest('.border-l-2')!;
    expect(findingRail).not.toBe(epicRail);
    expect(epicRail.contains(findingRail)).toBe(true);
    expect(row(root, 'open-sub').closest('.border-l-2')).toBe(epicRail);
  });
});
