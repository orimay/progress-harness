// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * THE TITLE HAS ITS OWN LINE, UNDER EVERY PILL, BADGE AND CONTROL (user message
 * msg:dpm0m5y338yheyvgtoh4). Sharing a line with them, a long title at 360px was squeezed into a
 * column a few characters wide.
 */
const longTitle = Array.from({ length: 5 }, (_, i) => `clause ${i + 1} of a long task title for a narrow panel`).join(', ');

const task = {
  id: 't1abcdef',
  ask: 'do it',
  summary: longTitle,
  state: 'in_progress',
  tags: ['webview'],
  acs: ['a criterion'],
} as BoardTask;

afterEach(cleanup);

function expectOwnLine(collapsed: boolean) {
  const title = screen.getByText(longTitle);
  const row = title.previousElementSibling!;
  // The state pill, the id, the badges and every control sit in the one row above it.
  for (const el of [
    screen.getByText('running'),
    screen.getByText('t1abcd'),
    screen.getByRole('button', { name: /^Move this task one place earlier/ }),
    screen.getByRole('button', { name: /^(Expand|Collapse) task/ }),
    screen.getByRole('button', { name: /^Stop working this task/ }),
    screen.getByRole('button', { name: /^Mark this task finished/ }),
    screen.getByRole('button', { name: /^Park this task/ }),
  ])
    expect(row.contains(el)).toBe(true);
  // The tag badges are painted on a collapsed row only.
  if (collapsed) expect(row.contains(screen.getByText('webview'))).toBe(true);
  // Nothing else shares its line: the row above and the title are all the block holds.
  expect([...title.parentElement!.children]).toEqual([row, title]);
  expect(title.closest('button')).toBeNull();
  expect(title.className).not.toMatch(/flex-1|truncate|line-clamp/);
}

describe('the title on a task row', () => {
  it('sits on its own line below the pill, badges, id and controls of a collapsed row', () => {
    render(TaskRow, { props: { task, send: () => {} } });
    expectOwnLine(true);
  });

  it('stays there once the row is expanded', async () => {
    render(TaskRow, { props: { task, send: () => {} } });
    const header = screen.getByRole('button', { name: /^Expand task/ });
    await fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expectOwnLine(false);
  });
});
