// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: { type: string; ask?: string; root?: string; attachments?: { name: string }[] }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string }) => posted.push(msg),
}));

const { boardReady } = await import('./boot');
const { resetInFlight } = await import('./in-flight');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * A CAPTURE STAYS WITH ITS FOLDER (msg:45hh7iiu1sm573p7czod): "when I add a task and switch to
 * another folder, I see my text logged for another folder". The words carry the folder they were
 * typed in to the host, and their "Filing…" row is shown under that folder's tab only.
 */
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^New task/ });
const capture = () => fireEvent.click(screen.getByRole('button', { name: /^Capture/ }));
const filed = () => posted.filter(m => m.type === 'createTask');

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

it('shows the words just added only under the folder they were added in', async () => {
  await fireEvent.update(box(), 'Fix the login in A');
  await capture();
  expect(filed().map(m => [m.ask, m.root])).toEqual([['Fix the login in A', '/a']]);
  expect(screen.queryByText('Fix the login in A')).not.toBeNull();

  await inFolder('/b');
  expect(screen.queryByText('Fix the login in A')).toBeNull();

  await inFolder('/a');
  expect(screen.queryByText('Fix the login in A')).not.toBeNull();
});

it('files a capture whose file is still being read at the switch in the folder it was pressed in', async () => {
  const input = screen.getByLabelText<HTMLInputElement>('Files to attach to this task');
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [new File(['line one\n'], 'a.log', { type: 'text/plain' })],
  });
  await fireEvent.change(input);
  await fireEvent.update(box(), 'Read this log in A');
  await capture();
  await inFolder('/b');

  await waitFor(() => expect(filed()).toHaveLength(1));
  expect(filed().map(m => [m.ask, m.root, m.attachments?.map(a => a.name)])).toEqual([
    ['Read this log in A', '/a', ['a.log']],
  ]);
  expect(screen.queryByText('Read this log in A')).toBeNull();
});
