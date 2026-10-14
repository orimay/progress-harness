// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/** The board shows which criterion was taken from which subtask (msg axaw7buj). */
const task: BoardTask = {
  id: 'task1',
  ask: 'The body',
  state: 'validating',
  acs: ['The child part works', 'The parent glue works'],
  acChecks: [
    { ac: 1, checked: 'taken from subtask kid123', result: 'Validated (independent re-check): child re-ran', subtask: 'kid123' },
    { ac: 2, checked: 'node -e "process.exit(0)"', result: 'exit 0' },
  ],
};

afterEach(cleanup);

describe('a criterion taken from a subtask', () => {
  it('is labelled with that subtask; one checked here is not', async () => {
    render(TaskRow, { props: { task, focused: true, send: () => {} } });
    const heading = screen
      .getAllByRole('button')
      .find(b => b.hasAttribute('aria-expanded') && /Acceptance criteria/.test(b.textContent ?? '')) as HTMLElement;
    await fireEvent.click(heading);
    const labels = screen.getAllByText(/^from subtask /);
    expect(labels).toHaveLength(1);
    expect(labels[0].textContent).toBe('from subtask kid123');
    expect(labels[0].title).toContain('AC 1 is taken from subtask kid123');
  });
});
