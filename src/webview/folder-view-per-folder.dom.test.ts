// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardSnapshot, FolderTab, HostMessage } from '../shared/protocol.ts';

const posted: { type: string; root?: string; view?: string; task?: string }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (msg: { type: string }) => posted.push(msg) }));

const { resetBoard } = await import('./board-store');
const { boardReady } = await import('./boot');
const { resetInFlight } = await import('./in-flight');
const { focusedTaskId, openTask, resetFolderTabs } = await import('./nav');
const { EMPTY_BOARD } = await import('../shared/empty-board.ts');
const { default: App } = await import('./App.vue');

/**
 * EACH FOLDER REMEMBERS ITS OPEN VIEW TAB (msg:j0k7a4xinuuuoz9p5y0h): switching to another folder
 * and back shows the tab that folder was last on, and the host's stored tab reopens it after a
 * reload.
 */
const tab = (root: string, active: boolean, view?: string, task?: string): FolderTab => ({
  root,
  name: root.split('/').pop() ?? root,
  renamed: false,
  preview: false,
  active,
  working: false,
  supervised: false,
  questions: null,
  answers: null,
  ...(view ? { view } : {}),
  ...(task ? { task } : {}),
});

const board = (active: string, views: Record<string, string> = {}, tasks: Record<string, string> = {}): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  root: active,
  tabs: ['/w/a', '/w/b'].map(root => tab(root, root === active, views[root], tasks[root])),
});

let version = 0;
const host = async (payload: BoardSnapshot) => {
  const msg: HostMessage = { type: 'snapshot', payload, version: ++version };
  window.dispatchEvent(new MessageEvent('message', { data: msg }));
  await new Promise(r => setTimeout(r));
};

const shown = () => document.querySelector('[aria-current="page"]')?.textContent?.trim() ?? '';

beforeEach(() => {
  resetBoard();
  resetFolderTabs();
  boardReady.value = false;
  posted.length = 0;
});
afterEach(() => {
  cleanup();
  resetInFlight();
});

it('shows each folder on the view tab it was last on', async () => {
  render(App);
  await host(board('/w/a'));
  await fireEvent.click(screen.getByRole('button', { name: /^Tasks/ }));
  expect(shown()).toMatch(/^Tasks/);
  expect(posted.filter(m => m.type === 'setFolderView')).toMatchObject([{ root: '/w/a', view: 'tasks' }]);

  await host(board('/w/b'));
  expect(shown()).toMatch(/^Board/);

  await host(board('/w/a'));
  expect(shown()).toMatch(/^Tasks/);
});

it('reopens each folder on its stored view tab after a reload', async () => {
  render(App);
  await host(board('/w/a', { '/w/a': 'tasks', '/w/b': 'findings' }));
  expect(shown()).toMatch(/^Tasks/);

  await host(board('/w/b', { '/w/a': 'tasks', '/w/b': 'findings' }));
  expect(shown()).toMatch(/^Findings/);
  expect(posted.filter(m => m.type === 'setFolderView')).toEqual([]);
});

// User note dx99830a: "applies to tasks open by links too".
it('brings back the task a link opened in each folder, after a switch and after a reload', async () => {
  render(App);
  await host(board('/w/a'));
  openTask('abc123');
  await host(board('/w/a'));
  expect(posted.filter(m => m.type === 'setFolderView')).toMatchObject([{ root: '/w/a', view: 'tasks', task: 'abc123' }]);

  await host(board('/w/b', { '/w/b': 'tasks' }));
  expect(shown()).toMatch(/^Tasks/);
  expect(focusedTaskId.value).toBeNull();

  await host(board('/w/a'));
  expect(shown()).toMatch(/^Tasks/);
  expect(focusedTaskId.value).toBe('abc123');

  cleanup();
  resetBoard();
  resetFolderTabs();
  render(App);
  await host(board('/w/b', { '/w/a': 'tasks', '/w/b': 'tasks' }, { '/w/a': 'abc123', '/w/b': 'def456' }));
  expect(focusedTaskId.value).toBe('def456');
  await host(board('/w/a', { '/w/a': 'tasks', '/w/b': 'tasks' }, { '/w/a': 'abc123', '/w/b': 'def456' }));
  expect(focusedTaskId.value).toBe('abc123');
});
