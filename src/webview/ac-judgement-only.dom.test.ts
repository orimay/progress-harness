// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * The user sees which criteria no executable proof ran for (msg 0yup6sxm6f4gr8atqbvs), so a
 * happy-path suite cannot stand in for all of them unmarked.
 */
const task: BoardTask = {
  id: 'task1',
  ask: 'The body',
  state: 'validating',
  acs: ['The check exits 0', 'The file reads well'],
  acChecks: [
    { ac: 1, checked: 'node -e "process.exit(0)"', result: 'exit 0' },
    { ac: 2, checked: 'read thing.txt line 1', result: 'reads well', judgement: 'is not a command that ran in this check' },
  ],
};

afterEach(cleanup);

describe('a criterion with only judgement behind it', () => {
  it('is labelled judgement only, with the reason; a proven one is not', async () => {
    render(TaskRow, { props: { task, focused: true, send: () => {} } });
    const heading = screen
      .getAllByRole('button')
      .find(b => b.hasAttribute('aria-expanded') && /Acceptance criteria/.test(b.textContent ?? '')) as HTMLElement;
    await fireEvent.click(heading);
    const labels = screen.getAllByText('judgement only');
    expect(labels).toHaveLength(1);
    expect(labels[0].title).toContain('AC 2 has no executable proof: it is not a command that ran in this check');
  });
});
