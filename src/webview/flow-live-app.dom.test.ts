// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardSnapshot, BoardTask, FolderTab } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { resetBoard } = await import('./board-store');
const { boardReady } = await import('./boot');
const { resetInFlight } = await import('./in-flight');
const { EMPTY_BOARD, UNREAD_COUNTS } = await import('../shared/empty-board.ts');
const { createFrameSender } = await import('../extension/board-frames.ts');
const { default: App } = await import('./App.vue');

/**
 * USER REPORT, 2026-11-03: the flow showed only two tasks done; a window reload showed two
 * waiting and one being worked on. Frames go through the host's own frame sender, as live.
 */
const tab = (root: string, active: boolean): FolderTab => ({
  root, name: root.split('/').pop() ?? root, renamed: false, preview: false, active,
  working: false, supervised: false, questions: null, answers: null,
});
const task = (id: string, state: string): BoardTask => ({ id, ask: id, state, stateRaw: state }) as BoardTask;
const tabs = (active: string) => [tab('/w/a', active === '/w/a'), tab('/w/b', active === '/w/b')];
const read = (root: string, tasks: BoardTask[], counts: Partial<BoardSnapshot['counts']>): BoardSnapshot => ({
  ...EMPTY_BOARD, connected: true, root, tabs: tabs(root), tasks,
  counts: { ...UNREAD_COUNTS, open: 0, active: 0, validating: 0, blocked: 0, parked: 0, questions: 0, ...counts },
});

let sender = createFrameSender();
const host = async (snap: BoardSnapshot) => {
  const frame = sender.next(snap);
  if (frame) window.dispatchEvent(new MessageEvent('message', { data: frame }));
  await new Promise(r => setTimeout(r));
  await new Promise(r => setTimeout(r));
};
const stop = (c: Element, label: string) => c.querySelector(`[aria-label^="${label}:"]`)?.getAttribute('aria-label') ?? '';

beforeEach(() => {
  resetBoard();
  sender = createFrameSender();
  boardReady.value = false;
});
afterEach(() => {
  cleanup();
  resetInFlight();
});

it('flow follows every frame after a folder switch, without a reload', async () => {
  const { container } = render(App);
  await new Promise(r => setTimeout(r));
  await host(read('/w/a', [task('a1', 'open')], { open: 1, doneSession: 2 }));
  // Switch to b: the instant frame is b still reading, then b's fresh read lands as a patch.
  await host({ ...read('/w/b', [], { doneSession: 2 }), counts: { ...UNREAD_COUNTS, doneSession: 2 }, connected: false, trackerPending: true });
  await host(read('/w/b', [task('b1', 'in_progress'), task('b2', 'questions'), task('b3', 'questions')], { active: 1, parked: 2, questions: 2, doneSession: 2 }));
  expect(stop(container, 'Being worked on')).toMatch(/^Being worked on: 1/);
  expect(stop(container, 'Waiting on you')).toMatch(/^Waiting on you: 2/);
  // Live: b1 finishes, b2 is picked up.
  await host(read('/w/b', [task('b2', 'in_progress'), task('b3', 'questions')], { active: 1, parked: 1, questions: 1, doneSession: 3 }));
  expect(stop(container, 'Waiting on you')).toMatch(/^Waiting on you: 1/);
  expect(stop(container, 'Finished here')).toMatch(/^Finished here: 3/);
});
