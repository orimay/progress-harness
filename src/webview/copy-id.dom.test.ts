// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');
const { default: IdChip } = await import('./components/IdChip.vue');

/**
 * A CLICK ON AN ID COPIES THE WHOLE ID, PREFIX INCLUDED. User report, 2026-10-03: "if I click on
 * task e8em3j, I copy task:e8em3jkn23gduh23dih, same for message ids".
 */

const task: BoardTask = {
  id: 'e8em3jkn23gduh23dih',
  ask: 'Copy ids on click',
  state: 'open',
  messages: [{ id: '1mro6prysoowtxprons4', text: 'click on id should copy full id', triaged: true }],
};

let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

afterEach(cleanup);

describe('clicking an id', () => {
  it('copies the full task id from the shortened one in the task row header', async () => {
    render(TaskRow, { props: { task, send: () => {} } });
    const header = screen.getByRole('button', { expanded: false });
    await fireEvent.click(screen.getByText('e8em3j'));
    expect(writeText).toHaveBeenCalledWith('task:e8em3jkn23gduh23dih');
    // The copy does not also expand the task.
    expect(header.getAttribute('aria-expanded')).toBe('false');
  });

  it('copies the full message id, with the `message:` prefix, from a task’s message list', async () => {
    render(TaskRow, { props: { task, send: () => {} } });
    await fireEvent.click(screen.getByRole('button', { expanded: false }));
    await fireEvent.click(screen.getByRole('button', { name: /Originating message/ }));
    await fireEvent.click(screen.getByText('msg:1mro6prysoowtxprons4'));
    expect(writeText).toHaveBeenCalledWith('message:1mro6prysoowtxprons4');
  });

  it('copies the full message id when the id is painted shortened', async () => {
    render(IdChip, { props: { kind: 'message', id: '1mro6prysoowtxprons4', label: '1mro6p' } });
    await fireEvent.click(screen.getByText('1mro6p'));
    expect(writeText).toHaveBeenCalledWith('message:1mro6prysoowtxprons4');
  });

  it('does not double a prefix the id already carries', async () => {
    render(IdChip, { props: { kind: 'task', id: 'task:e8em3jkn23gduh23dih', label: 'e8em3j' } });
    await fireEvent.click(screen.getByText('e8em3j'));
    expect(writeText).toHaveBeenCalledWith('task:e8em3jkn23gduh23dih');
  });
});
