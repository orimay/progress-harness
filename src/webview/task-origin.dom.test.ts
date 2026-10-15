// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');
const { originTitle } = await import('./useBoard');

/**
 * WHERE A TASK CAME FROM (user request msg:6mxabj4of5ku22pn5ecg: "Tasks must show if they come
 * from user message or claude. it shouldn't be big and bright"). A quiet glyph in the row header,
 * its words in the header's accessible name.
 */
const task = (origin: BoardTask['origin']): BoardTask => ({ id: 't1abcdef', ask: 'do it', state: 'open', origin });

afterEach(cleanup);

describe('the origin mark on a task row', () => {
  it('names a task from the user’s message', () => {
    render(TaskRow, { props: { task: task('user'), send: () => {} } });
    expect(screen.getByRole('button', { name: /From your message/ })).toBeTruthy();
    expect(screen.getByTitle(originTitle('user')).textContent).toBe('●');
  });

  it('names a task from the harness with a different glyph', () => {
    render(TaskRow, { props: { task: task('claude'), send: () => {} } });
    expect(screen.getByRole('button', { name: /From Harness/ })).toBeTruthy();
    expect(screen.getByTitle(originTitle('claude')).textContent).toBe('✦');
  });

  it('marks a finding with the star alone: no separate finding pill', () => {
    render(TaskRow, { props: { task: { ...task('claude'), finding: true }, send: () => {} } });
    expect(screen.getByTitle(originTitle('claude')).textContent).toBe('✦');
    expect(screen.queryByText('finding')).toBeNull();
  });

  it('explains both marks on hover, findings included', () => {
    expect(originTitle('user')).toMatch(/you asked/i);
    expect(originTitle('claude')).toMatch(/finding/i);
  });

  it('is not a pill: no border, no fill, nothing louder than the id beside it', () => {
    render(TaskRow, { props: { task: task('claude'), send: () => {} } });
    const mark = screen.getByTitle(originTitle('claude'));
    expect(mark.className).not.toMatch(/\b(border|rounded-full|bg-)/);
    expect(mark.className).toMatch(/text-\[9px\]/);
  });
});
