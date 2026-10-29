// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/** A parent's research runs show under it: question, state, age. */
const minsAgo = (m: number): string => new Date(Date.now() - m * 60_000 - 20_000).toISOString();

const task = (research?: BoardTask['research']): BoardTask => ({ id: 'par1', ask: 'body', state: 'in_progress', research });

async function openResearch(): Promise<HTMLElement> {
  const heading = screen
    .getAllByRole('button')
    .find(b => b.hasAttribute('aria-expanded') && /Research/.test(b.textContent ?? '')) as HTMLElement;
  await fireEvent.click(heading);
  return heading;
}

afterEach(cleanup);

describe('research rows on a task', () => {
  it('lists each record with its question, state and age', async () => {
    render(TaskRow, {
      props: {
        task: task([
          { id: 'r1', question: 'Where is the cap set?', state: 'running', createdAt: minsAgo(3) },
          { id: 'r2', question: 'Who calls stopParent?', state: 'answered', unread: true, createdAt: minsAgo(90) },
          { id: 'r3', question: 'Why does it hang?', state: 'timed-out', createdAt: minsAgo(20) },
        ]),
        focused: true,
        send: () => {},
      },
    });
    const heading = await openResearch();
    expect(heading.textContent).toContain('3');
    for (const [q, st, age] of [
      ['Where is the cap set?', 'running', '3m'],
      ['Who calls stopParent?', 'answered, unread', '1h'],
      ['Why does it hang?', 'timed out', '20m'],
    ]) {
      const row = screen.getByText(q).closest('li') as HTMLElement;
      expect(row.textContent).toContain(st);
      expect(row.textContent).toContain(age);
    }
  });

  it('shows no research section for a task with none', () => {
    render(TaskRow, { props: { task: task([]), focused: true, send: () => {} } });
    expect(screen.queryAllByRole('button').some(b => /Research/.test(b.textContent ?? ''))).toBe(false);
  });

  it('renders a record with an unparseable time without crashing or showing NaN', async () => {
    render(TaskRow, {
      props: { task: task([{ id: 'r1', question: 'Q?', state: 'failed', createdAt: 'garbage' }]), focused: true, send: () => {} },
    });
    await openResearch();
    const row = screen.getByText('Q?').closest('li') as HTMLElement;
    expect(row.textContent).toContain('failed');
    expect(row.textContent).not.toContain('NaN');
  });
});
