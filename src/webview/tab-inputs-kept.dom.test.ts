// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { applySnapshot } = await import('./board-store');
const { EMPTY_BOARD } = await import('../shared/empty-board.ts');
const { default: App } = await import('./App.vue');

/**
 * SWITCHING TABS KEEPS WHAT YOU TYPED. The user, verbatim: "when i switch between tabs I don't
 * want to lose what I have in inputs". The shell used to unmount the tab it left, which dropped
 * every half-typed box with it.
 */
// A tab with a badge is named "Tasks — 1: …", so match the label, not the whole name.
const openTab = (label: string) =>
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${label}( —|$)`) }));

afterEach(cleanup);

describe('a tab left and returned to', () => {
  it.each([
    ['Tasks', 'textbox', 'New task — describe the work in your own words', 'half a task'],
    ['Tasks', 'searchbox', 'Find a task — filter the list by words in its summary or description', 'login'],
    ['All tasks', 'searchbox', 'Find a task — filter the list by words in its summary or description', 'login'],
  ] as const)('%s keeps the words typed into its %s', async (tab, role, name, words) => {
    boardReady.value = true;
    applySnapshot({
      ...EMPTY_BOARD,
      tasks: [{ id: 't1', ask: 'Fix the login bug', state: 'open', origin: 'user', createdAt: '2026-09-20T00:00:00Z' }],
    });
    render(App);
    await openTab(tab);
    await fireEvent.update(screen.getByRole(role, { name }), words);

    await openTab('Board');
    expect(screen.queryByRole(role, { name })).toBeNull();
    await openTab(tab);

    expect(screen.getByRole(role, { name })).toHaveProperty('value', words);
  });
});
