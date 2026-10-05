// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { describeFilter, EMPTY_FILTER } from './task-filter.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * USER NOTE dx87f902 on task gxdc7rcbcm6dp8svl0bo: workers may be Claude Code or OpenCode, so the
 * agent side of "Made by" reads Harness, not Claude.
 */
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  root: '/work/a',
  tasks: [
    { id: 'useraaaaaaa', ask: 'Typed by the user', state: 'open', stateRaw: 'open', serveIndex: 0, origin: 'user' },
    { id: 'agentaaaaaa', ask: 'Filed by a worker', state: 'open', stateRaw: 'open', serveIndex: 1, origin: 'claude' },
  ],
};

afterEach(() => {
  cleanup();
  boardReady.value = false;
});

describe('Made by on the Tasks tab', () => {
  it('offers You and Harness, and Harness keeps only worker-filed tasks', async () => {
    boardReady.value = true;
    render(TasksTab, { props: { snapshot, send: () => undefined } });
    const label = screen.getByText('Made by');
    const chips = [...label.parentElement!.querySelectorAll('button')].map(b => b.textContent!.trim());
    expect(chips).toEqual(['You', 'Harness']);

    await fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    expect(screen.queryByRole('button', { name: /^Expand task: Filed by a worker/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Expand task: Typed by the user/ })).toBeNull();
  });

  it('says made by Harness in the filter summary', () => {
    expect(describeFilter({ ...EMPTY_FILTER, origin: 'claude' })).toBe('made by Harness');
  });
});
