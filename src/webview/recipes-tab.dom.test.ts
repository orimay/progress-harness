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
  {
    op: 'guide:x', scope: ROOT, version: 1, pinned: false, reason: 'derived', source: 'agent', trust: 'trialled',
    lastVerified: null, history: [],
    body: { carveOut: false, paths: ['scripts', 'src'], steps: 'Product: the bundle. 1) Never build. 2) Drive the tests.' },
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
    expect(row('test').querySelector('header')!.textContent).not.toContain('/work/a');
    expect(row('test').querySelector('[title="/work/a"]')!.textContent).toBe('a');
    expect(row('test').querySelectorAll('[data-version]').length).toBe(2);
  });

  it('ignores a frame read for another folder', async () => {
    acceptRecipes({ type: 'recipes', root: '/other', recipes: [] });
    await nextTick();
    expect(row('test')).not.toBeNull();
  });

  it('shows the body as labelled fields without opening the editor', () => {
    const card = row('guide:x');
    expect(card.textContent).toContain('Paths');
    expect([...card.querySelectorAll('[data-field="paths"] li')].map(l => l.textContent)).toEqual(['scripts', 'src']);
    expect([...card.querySelectorAll('[data-field="steps"] ol li')].map(l => l.textContent)).toEqual(['Never build.', 'Drive the tests.']);
    expect(card.querySelector('[data-field="steps"]')!.textContent).toContain('Product: the bundle.');
    expect(card.querySelector('[data-field="carveOut"]')!.textContent).toContain('Carve out');
    expect(card.querySelector('[data-field="carveOut"]')!.textContent).toContain('no');
    expect(card.textContent).not.toContain('{');
    expect(row('lint').textContent).toContain('eslint .');
  });

  it('locks and unlocks', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Lock test' }));
    expect(last()).toMatchObject({ type: 'pinRecipe', op: 'test', scope: ROOT, pinned: true });
    await fireEvent.click(screen.getByRole('button', { name: 'Unlock lint' }));
    expect(last()).toMatchObject({ type: 'pinRecipe', op: 'lint', scope: '', pinned: false });
  });

  it('reverts to an older version, never to the current one', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Revert test to v1' }));
    expect(last()).toMatchObject({ type: 'revertRecipe', op: 'test', scope: ROOT, version: 1 });
    expect(screen.queryByRole('button', { name: 'Revert test to v2' })).toBeNull();
  });

  it('edits through a trial with the probe command', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Edit test' }));
    await fireEvent.update(screen.getByLabelText('Argv of test'), 'faketest\n\n');
    await fireEvent.update(screen.getByLabelText('Trial command for test'), 'npm  run check');
    await fireEvent.click(screen.getByRole('button', { name: 'Trial and save test' }));
    expect(last()).toMatchObject({
      type: 'editRecipe', op: 'test', scope: ROOT, body: { argv: ['faketest'] }, probe: ['npm', 'run', 'check'],
    });
  });

  it('edits each field of an object body in its own control', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Edit guide:x' }));
    await fireEvent.update(screen.getByLabelText('Steps of guide:x'), 'Just run it.');
    await fireEvent.update(screen.getByLabelText('Paths of guide:x'), 'src\nlib');
    await fireEvent.click(screen.getByLabelText('Carve out of guide:x'));
    await fireEvent.update(screen.getByLabelText('Trial command for guide:x'), 'true');
    await fireEvent.click(screen.getByRole('button', { name: 'Trial and save guide:x' }));
    expect(last()).toMatchObject({ type: 'editRecipe', body: { carveOut: true, paths: ['src', 'lib'], steps: 'Just run it.' } });
  });

  it('edits a plain-text body as text', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Edit lint' }));
    await fireEvent.update(screen.getByLabelText('Body of lint'), 'eslint src');
    await fireEvent.update(screen.getByLabelText('Trial command for lint'), 'true');
    await fireEvent.click(screen.getByRole('button', { name: 'Trial and save lint' }));
    expect(last()).toMatchObject({ type: 'editRecipe', body: 'eslint src' });
  });

  it('cancel closes the editor and sends nothing', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Edit test' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel editing test' }));
    expect(screen.queryByLabelText('Argv of test')).toBeNull();
    expect(last().type).toBe('loadRecipes');
  });

  it('asks an agent for a change in plain words', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Change guide:x with words' }));
    await fireEvent.update(screen.getByLabelText('What to change in guide:x'), '  also run lint first  ');
    await fireEvent.click(screen.getByRole('button', { name: 'Send change for guide:x' }));
    expect(last()).toMatchObject({ type: 'askRecipeChange', op: 'guide:x', scope: ROOT, words: 'also run lint first' });
    expect(screen.queryByLabelText('What to change in guide:x')).toBeNull();
    const status = row('guide:x').querySelector('[role="status"]')!;
    expect(status.textContent).toContain('Sending');
    expect(screen.queryByRole('button', { name: 'Change guide:x with words' })).toBeNull();
  });

  it('sends no change request with empty words, and cancel closes it', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Change guide:x with words' }));
    await fireEvent.update(screen.getByLabelText('What to change in guide:x'), '   ');
    await fireEvent.click(screen.getByRole('button', { name: 'Send change for guide:x' }));
    expect(last().type).toBe('loadRecipes');
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel change for guide:x' }));
    expect(screen.queryByLabelText('What to change in guide:x')).toBeNull();
    expect(last().type).toBe('loadRecipes');
  });

  it('refuses to send an edit with no trial command', async () => {
    await fireEvent.click(screen.getByRole('button', { name: 'Edit test' }));
    await fireEvent.update(screen.getByLabelText('Trial command for test'), '   ');
    await fireEvent.click(screen.getByRole('button', { name: 'Trial and save test' }));
    expect(last().type).toBe('loadRecipes');
  });
});
