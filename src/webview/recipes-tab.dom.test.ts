// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, expect, it } from 'vitest';
import RecipesTab from './components/RecipesTab.vue';
import type { RecipeOp, RecipesStore } from './recipes-store.ts';

afterEach(cleanup);

function fakeStore() {
  const ops: RecipeOp[] = [
    {
      op: 'test',
      scope: '/work/a',
      commands: ['npm test'],
      sources: ['/work/a'],
      lastVerified: '2026-11-01',
      trust: 'trusted',
      pinned: false,
      history: [
        { version: 1, body: 'npm test', reason: 'seed', source: 'seed', auto: false, at: '2026-10-01' },
        { version: 2, body: 'npm test -- --run', reason: 'failed: watch mode hung', source: 'harness', auto: true, at: '2026-10-20' },
      ],
    },
    {
      op: 'lint',
      scope: '',
      commands: ['eslint .'],
      sources: ['machine'],
      lastVerified: null,
      trust: 'trial',
      pinned: true,
      history: [{ version: 1, body: 'eslint .', reason: 'seed', source: 'seed', auto: false, at: '2026-10-01' }],
    },
  ];
  const calls: string[] = [];
  const store: RecipesStore = {
    list: async () => structuredClone(ops),
    pin: async (op, scope, pinned) => {
      calls.push(`pin ${op} ${pinned}`);
      ops.find(o => o.op === op && o.scope === scope)!.pinned = pinned;
    },
    revert: async (op, scope, version) => {
      calls.push(`revert ${op} ${version}`);
      const o = ops.find(x => x.op === op && x.scope === scope)!;
      const body = o.history.find(h => h.version === version)!.body;
      o.history.push({ version: o.history.length + 1, body, reason: `revert to v${version}`, source: 'user', auto: false, at: 'now' });
      o.commands = [String(body)];
    },
    edit: async (op, scope, body) => {
      calls.push(`edit ${op} ${body}`);
      const o = ops.find(x => x.op === op && x.scope === scope)!;
      o.history.push({ version: o.history.length + 1, body, reason: 'edited', source: 'user', auto: false, at: 'now' });
      o.commands = [String(body)];
    },
  };
  return { store, calls };
}

const card = (op: string) => screen.getByRole('region', { name: `Recipe ${op}` });

it('shows each operation with commands, sources, trust, last verified and history with diff', async () => {
  render(RecipesTab, { props: { store: fakeStore().store } });
  const t = await screen.findByRole('region', { name: 'Recipe test' });
  expect(within(t).getAllByText('npm test').length).toBeGreaterThan(0);
  expect(within(t).getByText(/trusted/)).toBeTruthy();
  expect(within(t).getByText(/2026-11-01/)).toBeTruthy();
  expect(within(t).getByText(/failed: watch mode hung/)).toBeTruthy();
  expect(within(t).getByText('- npm test')).toBeTruthy();
  expect(within(t).getByText('+ npm test -- --run')).toBeTruthy();
  const l = card('lint');
  expect(within(l).getByText(/trial/)).toBeTruthy();
  expect(within(l).getByText(/never verified/i)).toBeTruthy();
  expect(within(l).getByText('Sources: machine')).toBeTruthy();
});

it('pin, revert and edit call the store and the list updates', async () => {
  const { store, calls } = fakeStore();
  render(RecipesTab, { props: { store } });
  const t = await screen.findByRole('region', { name: 'Recipe test' });
  await fireEvent.click(within(t).getByRole('button', { name: 'Pin' }));
  expect(await within(card('test')).findByRole('button', { name: 'Unpin' })).toBeTruthy();

  await fireEvent.click(within(card('test')).getByRole('button', { name: 'Revert to v1' }));
  expect(await within(card('test')).findByText(/revert to v1/)).toBeTruthy();

  await fireEvent.click(within(card('test')).getByRole('button', { name: 'Edit' }));
  await fireEvent.update(within(card('test')).getByRole('textbox', { name: 'Command' }), 'vitest run');
  await fireEvent.click(within(card('test')).getByRole('button', { name: 'Save' }));
  expect(await within(card('test')).findByText('+ vitest run')).toBeTruthy();

  expect(calls).toEqual(['pin test true', 'revert test 1', 'edit test vitest run']);
});
