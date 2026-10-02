// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: { type: string; id: string; attachments?: unknown[] }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string; id: string }) => posted.push(msg),
}));

const { boardReady } = await import('./boot');
const { acceptHostMessage } = await import('./bridge');
const { resetInFlight } = await import('./in-flight');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * THE CAPTURE BOX EMPTIES WHEN A TASK IS FILED (msg:0p4t2mhju44q1wivlmgz): "Sometimes when I fill
 * a task it doesn't clear the input and attachments." Both send paths, with and without files, a
 * file still being read when the send is pressed, and a refused write — which may put the words
 * back only with a message saying the capture failed.
 */
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^New task/ });
const chips = () => screen.queryAllByRole('button', { name: /^Remove / });
const failure = () => screen.queryByRole('alert');

const attach = async (name = 'run.log') => {
  const input = screen.getByLabelText<HTMLInputElement>('Files to attach to this task');
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [new File(['line one\n'], name, { type: 'text/plain' })],
  });
  await fireEvent.change(input);
};

const sends = {
  button: () => fireEvent.click(screen.getByRole('button', { name: /^Capture/ })),
  'Ctrl+Enter': () => fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true }),
} as const;

const lastCapture = () => posted.filter(m => m.type === 'createTask').at(-1)!;
const settle = (id: string) => acceptHostMessage({ type: 'intentSettled', id } as never);
const refuse = (id: string, message: string) =>
  acceptHostMessage({ type: 'intentFailed', id, message } as never);

beforeEach(() => {
  boardReady.value = true;
  render(TasksTab, { props: { snapshot: EMPTY_BOARD, send: () => undefined } });
});
afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetInFlight();
  posted.length = 0;
});

describe.each(Object.keys(sends) as (keyof typeof sends)[])('capturing with %s', how => {
  it('empties the box, and it stays empty while the board is slow and once it answers', async () => {
    await fireEvent.update(box(), 'Fix the login bug');
    await sends[how]();
    expect(box().value).toBe('');
    settle(lastCapture().id);
    await waitFor(() => expect(screen.getByText(/Captured — waiting for triage/)).toBeTruthy());
    expect(box().value).toBe('');
  });

  it('empties the text and the attachment chips', async () => {
    await fireEvent.update(box(), 'See the log');
    await attach();
    await waitFor(() => expect(chips()).toHaveLength(1));
    await sends[how]();
    expect(box().value).toBe('');
    expect(chips()).toHaveLength(0);
    settle(lastCapture().id);
    await waitFor(() => expect(screen.getByText(/Captured — waiting for triage/)).toBeTruthy());
    expect(chips()).toHaveLength(0);
  });

  it('files a file still being read with the capture, instead of leaving it in the box', async () => {
    await fireEvent.update(box(), 'See the log');
    // No wait for the chip: the send lands while the FileReader is still busy.
    await attach();
    await sends[how]();
    await waitFor(() => expect(posted.some(m => m.type === 'createTask')).toBe(true));
    expect(lastCapture().attachments).toHaveLength(1);
    expect(box().value).toBe('');
    expect(chips()).toHaveLength(0);
  });

  it('puts the words and files back only with a message that the capture failed', async () => {
    await fireEvent.update(box(), 'Fix the login bug');
    await attach();
    await waitFor(() => expect(chips()).toHaveLength(1));
    await sends[how]();
    expect(failure()).toBeNull();
    refuse(lastCapture().id, 'the board did not answer within 35s');
    await waitFor(() => expect(box().value).toBe('Fix the login bug'));
    expect(chips()).toHaveLength(1);
    expect(failure()?.textContent).toMatch(/Capture failed.*did not answer within 35s/s);
  });
});

it('drops the failure message on the next capture', async () => {
  await fireEvent.update(box(), 'Fix the login bug');
  await sends.button();
  refuse(lastCapture().id, 'no tracker');
  await waitFor(() => expect(failure()).not.toBeNull());
  await sends.button();
  expect(failure()).toBeNull();
});
