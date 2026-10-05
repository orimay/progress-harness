// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, expect, it, vi } from 'vitest';
import type { BoardSnapshot } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { applySnapshot } = await import('./board-store');
const { EMPTY_BOARD } = await import('../shared/empty-board.ts');
const { default: App } = await import('./App.vue');

/** SKILLS HAVE THEIR OWN TAB (msg:psjuhe4z4x9092a4whs8): "Skills should live on own tab, not in
 *  profiles tab". */
const dev = {
  guideCmd: 'guide',
  profiles: [],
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
  agentExtras: {
    root: '/work/a',
    skillsOff: [],
    skills: [{ name: 'grilling', description: '', from: ['claude'], author: '', scope: 'global', origins: [], accounts: [] }],
    plugins: [],
    pluginsOn: [],
    scanning: false,
  },
} as unknown as NonNullable<BoardSnapshot['dev']>;

const openTab = (label: string) =>
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${label}( —|$)`) }));

afterEach(cleanup);

it('lists skills on the Skills tab and not on the Profiles tab', async () => {
  boardReady.value = true;
  applySnapshot({ ...EMPTY_BOARD, dev });
  render(App);

  await openTab('Skills');
  expect(screen.getByRole('heading', { name: 'Skills for a' })).toBeTruthy();
  expect(screen.getByRole('checkbox', { name: /^grilling/ })).toBeTruthy();

  await openTab('Profiles');
  expect(screen.getByRole('button', { name: 'Re-check accounts' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Skills for a' })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: /^grilling/ })).toBeNull();
});
