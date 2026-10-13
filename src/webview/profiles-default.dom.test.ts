// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoardSnapshot, FolderTab, HostMessage } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));

const { resetBoard } = await import('./board-store');
const { boardReady } = await import('./boot');
const { resetInFlight } = await import('./in-flight');
const { resetFolderTabs } = await import('./nav');
const { EMPTY_BOARD } = await import('../shared/empty-board.ts');
const { default: App } = await import('./App.vue');

/**
 * NO PROFILES, OPEN ON PROFILES (msg:xmy6fihujj8pzrwx0vi4): "Profiles should be open by default,
 * when no profiles configured". Nothing runs until one exists, so that is the tab to land on.
 */
const tab = (view?: string): FolderTab => ({
  root: '/w/a',
  name: 'a',
  renamed: false,
  preview: false,
  active: true,
  working: false,
  supervised: false,
  questions: null,
  answers: null,
  ...(view ? { view } : {}),
});

const dev = (profiles: string[]) =>
  ({
    guideCmd: 'guide',
    profiles: profiles.map(name => ({ name, backend: 'claude' })),
    laneChains: [],
    disabledProfiles: [],
    observedIncapable: [],
    activeProfile: '',
    accounts: [],
    modelChoices: [],
    modelsLoading: false,
    backends: [],
    validateEnabled: false,
    watchEnabled: false,
    notifications: {},
  }) as unknown as NonNullable<BoardSnapshot['dev']>;

const board = (profiles: string[], view?: string): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  root: '/w/a',
  tabs: [tab(view)],
  dev: dev(profiles),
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
});
afterEach(() => {
  cleanup();
  resetInFlight();
});

it('opens on Profiles when no profile is configured', async () => {
  render(App);
  await host(board([]));
  expect(shown()).toMatch(/^Profiles/);
});

it('opens on the Board when a profile is configured', async () => {
  render(App);
  await host(board(['main']));
  expect(shown()).toMatch(/^Board/);
});

it('keeps the tab the folder was last on', async () => {
  render(App);
  await host(board([], 'tasks'));
  expect(shown()).toMatch(/^Tasks/);
});
