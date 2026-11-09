// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardSnapshot, BoardTask, FolderTab, HostMessage } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { resetBoard } = await import('./board-store');
const { boardReady } = await import('./boot');
const { resetInFlight } = await import('./in-flight');
const { EMPTY_BOARD, UNREAD_COUNTS } = await import('../shared/empty-board.ts');
const { default: App } = await import('./App.vue');

/**
 * USER REPORT (msg:jmwqqf6hm7q5jheai7pb): after a folder switch the lane showed stale data for a
 * while. A folder already read paints its own latest numbers the moment it is clicked, never the
 * folder being left nor a blank wait; and every frame shows on the next render.
 */
const tab = (root: string, active: boolean): FolderTab => ({
  root,
  name: root.split('/').pop() ?? root,
  renamed: false,
  preview: false,
  active,
  working: false,
  supervised: false,
  questions: null,
  answers: null,
});
const task = (id: string): BoardTask => ({ id, ask: id, state: 'open' });
const board = (active: string, open: number): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  root: active,
  counts: { ...UNREAD_COUNTS, open },
  tasks: Array.from({ length: open }, (_, i) => task(`${active}-${i}`)),
  tabs: [tab('/w/apps', active === '/w/apps'), tab('/w/client', active === '/w/client')],
});

let version = 0;
const host = async (payload: BoardSnapshot) => {
  const msg: HostMessage = { type: 'snapshot', payload, version: ++version };
  window.dispatchEvent(new MessageEvent('message', { data: msg }));
  await new Promise(r => setTimeout(r));
};
const tasksLabel = () =>
  screen.getByRole('button', { name: /^Tasks —|^Tasks$/ }).getAttribute('aria-label');

beforeEach(() => {
  resetBoard();
  boardReady.value = false;
});
afterEach(() => {
  cleanup();
  resetInFlight();
});

it('a folder read before paints its latest numbers on the first render after the click', async () => {
  const { container } = render(App);
  await host(board('/w/client', 2));
  await host(board('/w/client', 5)); // client changed while shown: the latest one counts
  await host(board('/w/apps', 3));
  expect(tasksLabel()).toMatch(/^Tasks — 3:/);

  await fireEvent.click(screen.getByRole('tab', { name: /^client —/ }));
  expect(tasksLabel()).toMatch(/^Tasks — 5:/);
  expect(container.textContent).not.toContain('apps-0');
  expect(container.textContent).not.toMatch(/Tasks — 2:/);
});

it('a folder never read still shows placeholders, not the folder being left', async () => {
  render(App);
  await host(board('/w/apps', 3));
  await fireEvent.click(screen.getByRole('tab', { name: /^client —/ }));
  expect(tasksLabel()).toBe('Tasks — not read yet');
});

it('each new frame shows on the next render, without a poll', async () => {
  render(App);
  await host(board('/w/apps', 3));
  expect(tasksLabel()).toMatch(/^Tasks — 3:/);
  await host(board('/w/apps', 7));
  expect(tasksLabel()).toMatch(/^Tasks — 7:/);
});
