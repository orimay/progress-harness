// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * A COLLAPSED ROW IS A PREVIEW (user message msg:e4l0pqzzdwcaycmkpogi): its title stops at two
 * lines, ending in `…`, until the row is opened. Never cut to one line (msg:621bn1smvnko098fstnr:
 * "task title is always truncated on Tasks view"), and the text itself is never shortened.
 */
const longTitle = Array.from(
  { length: 12 },
  (_, i) => `clause ${i + 1} of a task title far longer than two lines of a narrow sidebar`,
).join(', ');

afterEach(cleanup);

describe('the title on a task row', () => {
  it('is clamped to two lines while the row is collapsed', () => {
    render(TaskRow, {
      props: { task: { id: 't1abcdef', ask: 'do it', summary: longTitle, state: 'open' } as BoardTask, send: () => {} },
    });
    const title = screen.getByText(longTitle);
    expect(title.textContent).toBe(longTitle);
    expect(title.className).toMatch(/\bline-clamp-2\b/);
    expect(title.className).not.toMatch(/\btruncate\b/);
  });

  // Clamp clips at the padding edge: bottom padding showed half of a third line.
  it('keeps its spacing outside the clamp', () => {
    render(TaskRow, {
      props: { task: { id: 't1abcdef', ask: 'do it', summary: longTitle, state: 'open' } as BoardTask, send: () => {} },
    });
    expect(screen.getByText(longTitle).className).not.toMatch(/\b(p|py|pb)-\S+/);
  });

  // msg:us2mik8n6n16vlt76bu6: a running child task or finding shows its title in full.
  it('shows in full, with no clamp or fixed height, on a running child row while collapsed', () => {
    render(TaskRow, {
      props: {
        task: {
          id: 't914jiab',
          ask: 'do it',
          summary: longTitle,
          state: 'in_progress',
          parent: { id: 'rjwmskab', summary: 'the parent' },
        } as BoardTask,
        send: () => {},
      },
    });
    const title = screen.getByText(longTitle);
    expect(title.textContent).toBe(longTitle);
    expect(title.className).not.toMatch(/line-clamp|truncate|text-ellipsis|\b(max-)?h-/);
  });

  it('shows in full, with no clamp, once the row is open', async () => {
    render(TaskRow, {
      props: { task: { id: 't1abcdef', ask: 'do it', summary: longTitle, state: 'open' } as BoardTask, send: () => {} },
    });
    await fireEvent.click(screen.getByRole('button', { name: /^Expand task/ }));
    const title = screen.getByText(longTitle);
    expect(title.textContent).toBe(longTitle);
    expect(title.className).not.toMatch(/line-clamp|truncate|text-ellipsis/);
  });
});
