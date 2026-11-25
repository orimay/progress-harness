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
 * USER REPORT (msg:857dddz2bxa46rn2ujo8): switching folder tabs showed wrong data — the Tasks
 * count among it — until the new folder's read landed, and the first load did the same. Until a
 * folder's data is here the board shows placeholders, never the folder before's numbers. The host
 * paints the clicked folder 0.3–0.9 s after the click; until then the board says which folder is
 * opening.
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

const board = (active: string, open: number, extra: Partial<BoardSnapshot> = {}): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  root: active,
  counts: { ...UNREAD_COUNTS, open },
  tasks: Array.from({ length: open }, (_, i) => task(`${active}-${i}`)),
  tabs: [tab('/w/apps', active === '/w/apps'), tab('/w/client', active === '/w/client')],
  ...extra,
});

let version = 0;
const host = async (payload: BoardSnapshot) => {
  const msg: HostMessage = { type: 'snapshot', payload, version: ++version };
  window.dispatchEvent(new MessageEvent('message', { data: msg }));
  await new Promise(r => setTimeout(r));
};

const tasksTab = () => screen.getByRole('button', { name: /^Tasks —|^Tasks$/ });
const readyTile = (c: Element) => c.querySelector('[aria-label^="Ready to work:"]');

beforeEach(() => {
  resetBoard();
  boardReady.value = false;
});
afterEach(() => {
  cleanup();
  resetInFlight();
});

it('shows placeholders on first load, then the numbers once the first read lands', async () => {
  const { container } = render(App);
  // The Ready-to-work stop is a Flow node, and Vue Flow draws its nodes a tick after mount.
  await new Promise(r => setTimeout(r));
  expect(tasksTab().getAttribute('aria-label')).toBe('Tasks — not read yet');
  expect(readyTile(container)?.getAttribute('aria-label')).toBe('Ready to work: not read yet');
  expect(screen.getByText('reading')).toBeTruthy();

  // The settings-only first frame is not the data either.
  await host({ ...board('/w/apps', 0), connected: false, trackerPending: true });
  expect(tasksTab().getAttribute('aria-label')).toBe('Tasks — not read yet');
  expect(readyTile(container)?.getAttribute('aria-label')).toBe('Ready to work: not read yet');

  await host(board('/w/apps', 3));
  expect(tasksTab().getAttribute('aria-label')).toMatch(/^Tasks — 3:/);
  expect(readyTile(container)?.getAttribute('aria-label')).toMatch(/^Ready to work: 3 —/);
});

it('never shows the folder being left under the clicked tab, then shows the new folder', async () => {
  const { container } = render(App);
  await host(board('/w/apps', 3));
  expect(tasksTab().getAttribute('aria-label')).toMatch(/^Tasks — 3:/);

  await fireEvent.click(screen.getByRole('tab', { name: /^client —/ }));
  expect(screen.getByText('Opening client…').getAttribute('role')).toBe('status');
  expect(container.querySelector('main')?.hasAttribute('inert')).toBe(true);
  expect(tasksTab().getAttribute('aria-label')).toBe('Tasks — not read yet');
  expect(readyTile(container)?.getAttribute('aria-label')).toBe('Ready to work: not read yet');
  expect(container.textContent).not.toContain('apps-0');

  // A late frame of the folder being left changes nothing.
  await host(board('/w/apps', 3));
  expect(tasksTab().getAttribute('aria-label')).toBe('Tasks — not read yet');
  expect(readyTile(container)?.getAttribute('aria-label')).toBe('Ready to work: not read yet');

  // The host's first frame for a folder it has not read yet: still reading.
  await host({ ...board('/w/client', 0), connected: false, trackerPending: true });
  expect(screen.queryByText(/Opening/)).toBeNull();
  expect(tasksTab().getAttribute('aria-label')).toBe('Tasks — not read yet');
  expect(readyTile(container)?.getAttribute('aria-label')).toBe('Ready to work: not read yet');

  await host(board('/w/client', 2));
  expect(container.querySelector('main')?.hasAttribute('inert')).toBe(false);
  expect(tasksTab().getAttribute('aria-label')).toMatch(/^Tasks — 2:/);
  expect(readyTile(container)?.getAttribute('aria-label')).toMatch(/^Ready to work: 2 —/);
});

// msg:kl8izlxf9cf3qn1hjyxc: every folder stays live in the background, so a switch is instant.
it('switches at once to a folder the host read in the background, showing its latest state', async () => {
  const { container } = render(App);
  await host(board('/w/apps', 3));
  const behind = (payload: BoardSnapshot) =>
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'folderBoard', payload } satisfies HostMessage }));
  behind(board('/w/client', 1));
  // A later write in the background folder: the newer read wins.
  behind(board('/w/client', 2));
  await new Promise(r => setTimeout(r));
  // Background reads never paint over the open folder.
  expect(tasksTab().getAttribute('aria-label')).toMatch(/^Tasks — 3:/);

  await fireEvent.click(screen.getByRole('tab', { name: /^client —/ }));
  expect(screen.queryByText(/Opening/)).toBeNull();
  expect(container.querySelector('main')?.hasAttribute('inert')).toBe(false);
  expect(tasksTab().getAttribute('aria-label')).toMatch(/^Tasks — 2:/);
});

it('ignores a background read that is not a folder\'s data', async () => {
  render(App);
  await host(board('/w/apps', 3));
  const pending = { ...board('/w/client', 0), connected: false, trackerPending: true };
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'folderBoard', payload: pending } }));
  await fireEvent.click(screen.getByRole('tab', { name: /^client —/ }));
  expect(screen.getByText('Opening client…')).toBeTruthy();
});
