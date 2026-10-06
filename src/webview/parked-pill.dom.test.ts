// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * USER REQUEST msg:zitcru2k9c08l2c2y5dc: "parked status is not clear. it has questions, right?".
 * Parked is two tracker states: `questions` (an open question holds it) and `feedback` (the
 * reader pressed Park). The pill says which.
 */
const task = (stateRaw: BoardTask['stateRaw']): BoardTask => ({ id: 't1abcdef', ask: 'do it', state: 'open', stateRaw });

afterEach(cleanup);

describe('the pill on a parked task row', () => {
  it('says a question-held task waits on your answer', () => {
    render(TaskRow, { props: { task: task('questions'), send: () => {} } });
    const pill = screen.getByText('parked · needs your answer');
    expect(pill.getAttribute('title')).toContain('open question');
  });

  it('says only parked on a task the reader set aside', () => {
    render(TaskRow, { props: { task: task('feedback'), send: () => {} } });
    expect(screen.getByText('parked').getAttribute('title')).toContain('until you reopen it');
    expect(screen.queryByText(/needs your answer/)).toBeNull();
  });
});
