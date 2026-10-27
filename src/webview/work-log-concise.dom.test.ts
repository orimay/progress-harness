// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
Element.prototype.scrollIntoView = () => {};

const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * THE CARD'S WORK LOG IS CONCISE. User, 2026-10-27: users may not care about verbose messages.
 * Routine entries (rule acknowledgements, heartbeats) fold away; a long entry shows its first
 * sentence, the rest one click away.
 */
const LONG_TAIL = 'Ran the whole suite twice and the timing held at 3.1s both times on the same machine.';
const task: BoardTask = {
  id: 'task1',
  summary: 'Fix cache',
  ask: 'Fix the cache',
  state: 'in_progress',
  workLog: [
    { kind: 'finding', text: 'Cache key ignores locale.' },
    { kind: 'progress', text: '[moment end] rules shown', routine: true },
    { kind: 'progress', text: '[harness] Background command still running: `npm test`', routine: true },
    { kind: 'decision', text: `Key on locale too. ${LONG_TAIL} ${'Extra detail. '.repeat(20)}` },
  ],
};

const toggle = (label: RegExp) =>
  screen
    .getAllByRole('button')
    .find(b => b.hasAttribute('aria-expanded') && label.test(b.textContent?.trim() ?? '')) as HTMLElement;

afterEach(cleanup);

describe('the work log on the open card', () => {
  const openLog = async () => {
    render(TaskRow, { props: { task, focused: true, send: () => {} } });
    await fireEvent.click(toggle(/^▸\s*Work log/));
  };

  it('counts only useful entries in its heading', () => {
    render(TaskRow, { props: { task, focused: true, send: () => {} } });
    expect(toggle(/^▸\s*Work log/).textContent).toMatch(/Work log \(2\)/);
  });

  it('shows useful entries and hides routine ones until asked', async () => {
    await openLog();
    expect(screen.getByText('Cache key ignores locale.')).toBeTruthy();
    expect(screen.queryByText(/rules shown/)).toBeNull();
    expect(screen.queryByText(/Background command still running/)).toBeNull();
    await fireEvent.click(toggle(/^▸\s*2 routine entries/));
    expect(screen.getByText(/rules shown/)).toBeTruthy();
  });

  it('shows a long entry by its first sentence, the rest folded', async () => {
    await openLog();
    expect(screen.getByText('Key on locale too.')).toBeTruthy();
    const more = screen.getByText(/^more$/);
    const details = more.closest('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain(LONG_TAIL);
  });

  it('prints a short entry whole, with no fold', async () => {
    await openLog();
    const item = screen.getByText('Cache key ignores locale.').closest('li') as HTMLElement;
    expect(item.querySelector('details')).toBeNull();
  });
});
