// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentExtras, WebviewIntent } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { resetInFlight } = await import('./in-flight');
const { default: AgentExtrasPanel } = await import('./components/AgentExtras.vue');

/**
 * SKILLS ARE SWITCHED PER FOLDER (msg:b20jebcyf6g5msja98ar): the Skills tab shows the switches of
 * the folder the board is on, and a switch names that folder.
 */
const extrasOf = (root: string, skillsOff: string[]): AgentExtras => ({
  root,
  skillsOff,
  skills: [
    { name: 'grilling', description: '', from: ['claude'], author: '', scope: 'global', origins: [], accounts: [] },
    { name: 'tdd', description: '', from: ['claude'], author: '', scope: 'global', origins: [], accounts: [] },
  ],
  plugins: [],
  pluginsOn: [],
  scanning: false,
});
const box = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name: new RegExp(`^${name}`) });

afterEach(() => {
  cleanup();
  resetInFlight();
});

it("shows each folder's own selection and switches a skill for that folder only", async () => {
  const sent: WebviewIntent[] = [];
  const send = (i: WebviewIntent) => sent.push(i);
  const view = render(AgentExtrasPanel, { props: { extras: extrasOf('/work/a', ['grilling']), send } });

  expect(screen.getByRole('heading', { name: 'Skills for a' })).toBeTruthy();
  expect(box('grilling').checked).toBe(false);
  expect(box('tdd').checked).toBe(true);

  await view.rerender({ extras: extrasOf('/work/b', ['tdd']), send });
  expect(screen.getByRole('heading', { name: 'Skills for b' })).toBeTruthy();
  expect(box('grilling').checked).toBe(true);
  expect(box('tdd').checked).toBe(false);

  await fireEvent.click(box('grilling'));
  expect(sent).toEqual([{ type: 'setSkillOn', root: '/work/b', name: 'grilling', on: false }]);
});

/**
 * SKILLS GROUP BY SCOPE, THEN AUTHOR (msg:qkmireuw0cf7gik345cy): the folder's own skills under one
 * heading, global ones under another, and inside each a heading per author — skills that name
 * nobody under "Unknown author".
 */
it('groups skills by scope, then by author, with unknown authors in their own group', () => {
  const skill = (name: string, scope: 'global' | 'workspace', author: string) => ({
    name,
    description: '',
    from: ['claude'],
    scope,
    author,
    origins: [],
    accounts: [],
  });
  render(AgentExtrasPanel, {
    props: {
      extras: {
        root: '/work/app',
        skillsOff: [],
        skills: [
          skill('deploy', 'workspace', 'team'),
          skill('pdf', 'global', 'anthropics'),
          skill('tdd', 'global', 'mattpocock'),
          skill('grilling', 'global', 'mattpocock'),
          skill('morning', 'global', ''),
        ],
        plugins: [],
        pluginsOn: [],
        scanning: false,
      },
      send: () => undefined,
    },
  });

  const outline = screen
    .getAllByRole('heading')
    .filter(h => h.tagName === 'H4' || h.tagName === 'H5')
    .map(h => `${h.tagName}:${h.textContent?.trim()}`);
  expect(outline).toEqual([
    'H4:Workspace (app)',
    'H5:team',
    'H4:Global',
    'H5:anthropics',
    'H5:mattpocock',
    'H5:Unknown author',
  ]);

  // Each skill sits under its own author's heading.
  const under = (name: string) => {
    let el: Element | null = box(name).closest('div');
    while (el && el.tagName !== 'H5') el = el.previousElementSibling;
    return el?.textContent?.trim();
  };
  expect(under('deploy')).toBe('team');
  expect(under('pdf')).toBe('anthropics');
  expect(under('tdd')).toBe('mattpocock');
  expect(under('grilling')).toBe('mattpocock');
  expect(under('morning')).toBe('Unknown author');
});
