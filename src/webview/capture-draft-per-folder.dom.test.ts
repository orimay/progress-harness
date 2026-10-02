// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: { type: string; id: string; ask?: string; attachments?: { name: string }[] }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string; id: string }) => posted.push(msg),
}));

const { boardReady } = await import('./boot');
const { resetInFlight } = await import('./in-flight');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * THE CAPTURE BOX DRAFT STAYS WITH ITS FOLDER (msg:95xa62n2xxgwvyureg29): a half-typed ask and its
 * attachments are gone from the box in another folder, and back as left on returning.
 */
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^New task/ });
const chips = () => screen.queryAllByRole('button', { name: /^Remove / });

const attach = async (name: string) => {
  const input = screen.getByLabelText<HTMLInputElement>('Files to attach to this task');
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [new File(['line one\n'], name, { type: 'text/plain' })],
  });
  await fireEvent.change(input);
};

let view: ReturnType<typeof render>;
const inFolder = (root: string) =>
  view.rerender({ snapshot: { ...EMPTY_BOARD, root }, send: () => undefined });

beforeEach(() => {
  boardReady.value = true;
  view = render(TasksTab, { props: { snapshot: { ...EMPTY_BOARD, root: '/a' }, send: () => undefined } });
});
afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetInFlight();
  posted.length = 0;
});

it('keeps the typed ask and its attachment with their folder', async () => {
  await fireEvent.update(box(), 'Fix the login');
  await attach('a.log');
  await waitFor(() => expect(chips()).toHaveLength(1));

  await inFolder('/b');
  expect(box().value).toBe('');
  expect(chips()).toHaveLength(0);

  await inFolder('/a');
  expect(box().value).toBe('Fix the login');
  expect(chips().map(c => c.getAttribute('aria-label'))).toEqual([expect.stringContaining('a.log')]);
});

it('files only the active folder draft', async () => {
  await fireEvent.update(box(), 'Task for A');
  await attach('a.log');
  await waitFor(() => expect(chips()).toHaveLength(1));

  await inFolder('/b');
  await fireEvent.update(box(), 'Task for B');
  await fireEvent.click(screen.getByRole('button', { name: /^Capture/ }));
  const filed = posted.filter(m => m.type === 'createTask');
  expect(filed.map(m => [m.ask, m.attachments?.length ?? 0])).toEqual([['Task for B', 0]]);

  await inFolder('/a');
  expect(box().value).toBe('Task for A');
  expect(chips()).toHaveLength(1);
});

it('puts a file still being read at the switch into the folder it was attached in', async () => {
  // No wait for the chip: the switch lands while the FileReader is still busy.
  await attach('late.log');
  await inFolder('/b');
  await new Promise(r => setTimeout(r, 50));
  expect(chips()).toHaveLength(0);

  await inFolder('/a');
  await waitFor(() => expect(chips()).toHaveLength(1));
});
