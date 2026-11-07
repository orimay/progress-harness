// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardRecipe, BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD as BLANK } from '../shared/empty-board.ts';

const posted: { type: string; id: string; [key: string]: unknown }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string; id: string }) => posted.push(msg),
}));

const { acceptRecipes, resetRecipes } = await import('./recipes');
const { default: RecipesTab } = await import('./components/RecipesTab.vue');

const ROOT = '/work/a';
const snapshot: BoardSnapshot = { ...BLANK, root: ROOT };
const recipes: BoardRecipe[] = [
  {
    op: 'test', scope: ROOT, version: 2, body: { argv: ['npm', 'test'] }, pinned: false,
    reason: 'faster', source: 'task:x', trust: 'trialled', lastVerified: '2026-11-01T10:00:00.000Z',
    history: [
      { version: 1, body: { argv: ['npm', 'run', 'test'] }, reason: 'seeded', source: 'seed', auto: false, at: '2026-10-01T00:00:00.000Z' },
      { version: 2, body: { argv: ['npm', 'test'] }, reason: 'faster', source: 'task:x', auto: true, at: '2026-11-01T00:00:00.000Z' },
    ],
  },
  {
    op: 'lint', scope: '', version: 1, body: 'eslint .', pinned: true, reason: 'seeded',
    source: 'seed', trust: 'untrusted', lastVerified: null, history: [],
  },
];

const row = (op: string) => document.querySelector(`[data-recipe="${op}"]`) as HTMLElement;
const last = () => posted.at(-1)!;

beforeEach(async () => {
  render(RecipesTab, { props: { snapshot, send: () => undefined } });
  expect(last().type).toBe('loadRecipes');
  acceptRecipes({ type: 'recipes', root: ROOT, recipes });
  await nextTick();
});
afterEach(() => {
  cleanup();
  resetRecipes();
  posted.length = 0;
});

describe('the Recipes tab', () => {
  it('lists every recipe with trust, last verified and history', () => {
    expect(row('test').textContent).toContain('trialled');
    expect(row('test').textContent).toContain('2026-11-01');
    expect(row('lint').textContent).toContain('untrusted');
    expect(row('lint').textContent).toContain('never verified');
    expect(row('lint').textContent).toContain('machine');
    expect(row('test').querySelectorAll('[data-version]').length).toBe(2);
  });

  it('ignores a frame read for another folder', async () => {
    acceptRecipes({ type: 'recipes', root: '/other', recipes: [] });
    await nextTick();
    expect(row('test')).not.toBeNull();
  });

  it('pins and unpins', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Pin test' }));
    expect(last()).toMatchObject({ type: 'pinRecipe', op: 'test', scope: ROOT, pinned: true });
    await fireEvent.click(screen.getByRole('button', { name: 'Unpin lint' }));
    expect(last()).toMatchObject({ type: 'pinRecipe', op: 'lint', scope: '', pinned: false });
  });

  it('reverts to an older version, never to the current one', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Revert test to v1' }));
    expect(last()).toMatchObject({ type: 'revertRecipe', op: 'test', scope: ROOT, version: 1 });
    expect(screen.queryByRole('button', { name: 'Revert test to v2' })).toBeNull();
  });

  it('edits through a trial with the probe command', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Edit test' }));
    await fireEvent.update(screen.getByLabelText('Body of test'), '{"argv":["faketest"]}');
    await fireEvent.update(screen.getByLabelText('Trial command for test'), 'npm  run check');
    await fireEvent.click(screen.getByRole('button', { name: 'Trial and save test' }));
    expect(last()).toMatchObject({
      type: 'editRecipe', op: 'test', scope: ROOT, body: { argv: ['faketest'] }, probe: ['npm', 'run', 'check'],
    });
  });

  it('refuses to send an edit with bad JSON or no trial command', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Edit test' }));
    await fireEvent.update(screen.getByLabelText('Body of test'), '{bad');
    await fireEvent.update(screen.getByLabelText('Trial command for test'), 'true');
    await fireEvent.click(screen.getByRole('button', { name: 'Trial and save test' }));
    expect(last().type).toBe('loadRecipes');
    await fireEvent.update(screen.getByLabelText('Body of test'), '{}');
    await fireEvent.update(screen.getByLabelText('Trial command for test'), '   ');
    await fireEvent.click(screen.getByRole('button', { name: 'Trial and save test' }));
    expect(last().type).toBe('loadRecipes');
  });
});
