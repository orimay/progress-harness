// @vitest-environment happy-dom
import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: unknown[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (m: unknown) => posted.push(m) }));

const { boardReady } = await import('./boot');
const { default: TasksTab } = await import('./components/TasksTab.vue');
const { default: QuestionCard } = await import('./components/QuestionCard.vue');
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * USER, 2026-10-05: _"can't drag files to add"_. A file dragged off the disk onto the capture box
 * or an answer box is attached, same as the Attach button; text dragged in is left to the box.
 */
const files = () => ({ types: ['Files'], files: [new File(['line one\n'], 'run.log', { type: 'text/plain' })] });

/** Fires one drag event and answers whether the box took it over (`preventDefault`). */
const drag = async (kind: 'dragOver' | 'drop', box: HTMLElement, dataTransfer: object) => {
  const e = createEvent[kind](box, { dataTransfer });
  await fireEvent(box, e);
  return e.defaultPrevented;
};

const dropOn = async (box: HTMLElement) => {
  expect(await drag('dragOver', box, files()), 'dragover must be cancelled, or the drop never lands').toBe(true);
  expect(await drag('drop', box, files())).toBe(true);
};

const captureBox = () => {
  boardReady.value = true;
  render(TasksTab, { props: { snapshot: EMPTY_BOARD, send: () => undefined } });
  return screen.getByRole('textbox', { name: /^New task/ });
};

afterEach(() => {
  cleanup();
  boardReady.value = false;
});

describe('dropping a file', () => {
  it('on the capture box attaches it', async () => {
    await dropOn(captureBox());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove run.log from this task' })).toBeTruthy());
  });

  it('on an answer box attaches it to the answer', async () => {
    render(QuestionCard, { props: { question: { id: 'q1', taskId: 't1', ask: 'Which log?' } } });
    await dropOn(screen.getByRole('textbox', { name: 'Your answer to this question' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove run.log from this answer' })).toBeTruthy(),
    );
  });

  /** USER, 2026-10-05: _"can't send message (answer question) with only files attached"_. */
  it('sends an answer of files alone, and nothing when the box is empty', async () => {
    const { emitted } = render(QuestionCard, { props: { question: { id: 'q1', taskId: 't1', ask: 'Which log?' } } });
    const answer = screen.getByRole('button', { name: /^Answer/ });
    await fireEvent.click(answer);
    expect(emitted().answer).toBeUndefined();

    await dropOn(screen.getByRole('textbox', { name: 'Your answer to this question' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove run.log from this answer' })).toBeTruthy());
    await fireEvent.click(answer);
    const [[sent]] = emitted().answer as [[{ answer: string; attachments: { name: string }[] }]];
    expect(sent.answer).toBe('');
    expect(sent.attachments.map(f => f.name)).toEqual(['run.log']);
  });

  /** USER, 2026-10-05: _"can't add files to context"_ — the task card's Add context box takes files too. */
  it('on the Add context box attaches it, and the note carries it', async () => {
    render(TaskRow, {
      props: { task: { id: 't1', ask: 'Fix it', summary: 'Fix it', state: 'open' }, focused: true, send: () => {} },
    });
    await dropOn(screen.getByRole('textbox', { name: 'Add context to this task' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove run.log from this note' })).toBeTruthy());
    posted.length = 0;
    await fireEvent.click(screen.getByRole('button', { name: 'Add this context to the task' }));
    const sent = JSON.stringify(posted);
    expect(sent).toContain('"type":"addTaskContext"');
    expect(sent).toContain('"name":"run.log"');
  });

  it('leaves a text drag to the box', async () => {
    expect(await drag('dragOver', captureBox(), { types: ['text/plain'], files: [] })).toBe(false);
  });
});
