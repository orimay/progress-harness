// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * A TASK'S TITLE IS NEVER CUT OFF (user message msg:621bn1smvnko098fstnr: "task title is always
 * truncated on Tasks view"). A long title wraps onto as many lines as it needs.
 */
const longTitle = Array.from(
  { length: 12 },
  (_, i) => `clause ${i + 1} of a task title far longer than two lines of a narrow sidebar`,
).join(', ');

afterEach(cleanup);

describe('the title on a task row', () => {
  it('shows a title longer than two lines in full, with no clamp or truncation', () => {
    render(TaskRow, {
      props: { task: { id: 't1abcdef', ask: 'do it', summary: longTitle, state: 'open' } as BoardTask, send: () => {} },
    });
    const title = screen.getByText(longTitle);
    expect(title.textContent).toBe(longTitle);
    expect(title.className).not.toMatch(/line-clamp|truncate|text-ellipsis/);
  });
});
